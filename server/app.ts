// The heart of Tenmans. The website and the Discord bot both call this class, and both
// listen to its events, so a pick made in one shows up in the other straight away.

import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type {
  Lobby,
  LobbyAction,
  LobbySettings,
  MatchSummary,
  PlayerCard,
  Profile,
  ProfileMate,
  Role,
  TeamIndex,
} from '../shared/types.ts';
import { seedElo } from './core/elo.ts';
import { applyAction, applyTimeout, createLobby, currentMap, finishMap, isActive, LobbyError, plays, type Context } from './core/lobby.ts';
import type { Choices, LineStats, Store } from './db.ts';
import type { GameContent } from './stats/content.ts';
import { parseRiotId, StatsError, tierName, type ExternalMatch, type StatsProvider } from './stats/provider.ts';

const GAME = 'valorant' as const;
const TICK_MS = 500;
const CHECK_EVERY_MS = 90_000;
/** No custom game is over sooner than this, so don't spend requests looking. */
const FIRST_CHECK_MS = 10 * 60_000;
/** How often people can ask for a check themselves, so a mashed button can't use up the stats limit. */
const ASK_AGAIN_MS = 20_000;
/** How long to keep looking for a scoreboard after a score was entered by hand. */
const SCOREBOARD_WINDOW_MS = 6 * 60 * 60_000;
const RANK_REFRESH_MS = 12 * 60 * 60_000;
/** Looking up someone's agents takes a few requests, so everyone takes turns and the limit is never close. */
const AGENTS_EVERY_MS = 30_000;
const AGENTS_RETRY_MS = 10 * 60_000;
/** Agents to send along with every card. Profiles have the full list. */
const CARD_AGENTS = 3;

export type Actor = { id: string; admin: boolean };

export type AppEvents = {
  /** A lobby changed. `previous` is null for a new lobby. */
  lobby: [lobby: Lobby, previous: Lobby | null];
  players: [];
  /** A match finished, or got its scoreboard. */
  match: [match: MatchSummary, kind: 'finished' | 'scoreboard' | 'edited'];
  voice: [];
  content: [];
};

export class App extends EventEmitter<AppEvents> {
  readonly store: Store;
  readonly stats: StatsProvider;
  readonly content: GameContent;
  private lobbies = new Map<string, Lobby>();
  private voice = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private checking = new Set<number>();
  private asked = new Map<number, number>();
  private rotation = 0;
  private lastAgents = 0;

  constructor(store: Store, stats: StatsProvider, content: GameContent) {
    super();
    this.store = store;
    this.stats = stats;
    this.content = content;
    for (const lobby of store.activeLobbies()) this.lobbies.set(lobby.id, lobby);
  }

  start() {
    this.timers.push(
      setInterval(() => this.tick(), TICK_MS),
      setInterval(() => void this.checkMatches(), CHECK_EVERY_MS),
      setInterval(() => void this.refreshOldestRank(), 5 * 60_000),
      setInterval(() => void this.refreshAgents(), AGENTS_EVERY_MS),
    );
    void this.content.start(() => this.emit('content'));
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.content.stop();
  }

  // ---- Players ------------------------------------------------------------

  players(): PlayerCard[] {
    const roleOf = new Map(this.content.agents.map((agent) => [agent.id, agent.role]));
    return this.store.cards(GAME, this.voice).map((card) => ({
      ...card,
      position: mostPlayedRole(card.played?.agents ?? card.customAgents, roleOf) ?? card.roles[0] ?? null,
      played: card.played && { ...card.played, agents: card.played.agents.slice(0, CARD_AGENTS) },
      customAgents: card.customAgents.slice(0, CARD_AGENTS),
    }));
  }

  /** Makes sure a Discord member exists here and has their current name. */
  seen(member: { id: string; name: string; avatar: string | null }) {
    if (this.store.savePlayer(member.id, member.name, member.avatar)) this.emit('players');
  }

  setVoice(members: string[]) {
    this.voice = new Set(members);
    this.emit('voice');
  }

  voiceMembers(): string[] {
    return [...this.voice];
  }

  async linkRiot(playerId: string, riotId: string) {
    const { name, tag } = parseRiotId(riotId);
    const account = await this.stats.account(name, tag);
    const owner = this.store.accounts(GAME).find((a) => a.puuid === account.puuid && a.playerId !== playerId);
    if (owner) {
      throw new StatsError(`${account.handle} is already linked to ${this.store.player(owner.playerId)?.name ?? 'someone else'}.`);
    }
    const rank = await this.stats.rank(account.puuid, account.region);
    this.store.saveAccount(GAME, {
      playerId,
      ...account,
      tier: rank.tier,
      tierName: tierName(rank.tier),
      rr: rank.rr,
      peakTier: rank.peakTier,
      peakTierName: tierName(rank.peakTier),
      updatedAt: Date.now(),
    });
    // Rank only sets the starting point. After the first game, results decide.
    if (this.store.rating(playerId, GAME).games === 0) this.store.setSeed(playerId, GAME, seedElo(rank.tier, rank.peakTier));
    this.emit('players');
    void this.refreshAgents();
  }

  unlinkRiot(playerId: string) {
    this.store.removeAccount(playerId, GAME);
    this.emit('players');
  }

  /** Anything left out stays as it is. */
  setChoices(playerId: string, change: Partial<Choices>) {
    const { roles, agent, prefer, avoid } = { ...this.store.player(playerId)!, ...change };
    for (const other of [prefer, avoid]) {
      if (other === playerId) throw new LobbyError("You can't pick yourself.");
      if (other !== null && !this.store.player(other)) throw new LobbyError("That player doesn't exist.");
    }
    if (prefer !== null && prefer === avoid) throw new LobbyError("You can't prefer and avoid the same person.");
    this.store.setChoices(playerId, { roles, agent, prefer, avoid });
    this.emit('players');
  }

  setSeed(playerId: string, seed: number) {
    this.store.setSeed(playerId, GAME, seed);
    this.emit('players');
  }

  profile(playerId: string): Profile | null {
    const cards = this.players();
    const player = cards.find((card) => card.id === playerId);
    if (!player) return null;
    const ranked = cards.filter((card) => card.games > 0);
    const matches = this.store.matches({ game: GAME, playerId, limit: 500 });

    const maps = new Map<string, { games: number; wins: number }>();
    const agents = new Map<string, { games: number; wins: number; acs: number; kills: number; deaths: number }>();
    const mates = new Map<string, { games: number; wins: number }>();
    const rivals = new Map<string, { games: number; wins: number }>();
    const count = <T extends { games: number; wins: number }>(map: Map<string, T>, key: string, won: boolean, empty: T): T => {
      const entry = map.get(key) ?? empty;
      entry.games++;
      if (won) entry.wins++;
      map.set(key, entry);
      return entry;
    };

    const history: Profile['history'] = [];
    for (const match of [...matches].reverse()) {
      const line = match.lines.find((l) => l.playerId === playerId)!;
      const won = wonBy(match, line.team);
      history.push({ matchId: match.id, at: match.endedAt!, elo: line.eloBefore + line.eloDelta, delta: line.eloDelta, map: match.map, won });
      if (match.map) count(maps, match.map, won, { games: 0, wins: 0 });
      if (line.agent && line.acs !== null) {
        const entry = count(agents, line.agent, won, { games: 0, wins: 0, acs: 0, kills: 0, deaths: 0 });
        entry.acs += line.acs;
        entry.kills += line.kills!;
        entry.deaths += line.deaths!;
      }
      for (const other of match.lines) {
        if (other.playerId !== playerId) count(other.team === line.team ? mates : rivals, other.playerId, won, { games: 0, wins: 0 });
      }
    }

    const rate = (entry: { games: number; wins: number }) => entry.wins / entry.games;
    const people = (map: typeof mates, best: boolean): ProfileMate[] =>
      [...map]
        .filter(([, entry]) => entry.games >= 3)
        .sort(([, a], [, b]) => (best ? rate(b) - rate(a) : rate(a) - rate(b)) || b.games - a.games)
        .slice(0, 3)
        .map(([id, entry]) => {
          const card = cards.find((c) => c.id === id)!;
          return { player: { id, name: card.name, avatar: card.avatar }, ...entry };
        });

    return {
      player,
      rank: player.games > 0 ? ranked.indexOf(player) + 1 : null,
      peakElo: this.store.rating(playerId, GAME).peak,
      history,
      maps: [...maps].map(([map, entry]) => ({ map, ...entry })).sort((a, b) => b.games - a.games),
      agents: [...agents]
        .map(([agent, e]) => ({ agent, games: e.games, wins: e.wins, acs: e.acs / e.games, kd: e.kills / Math.max(1, e.deaths) }))
        .sort((a, b) => b.games - a.games),
      played: this.store.cards(GAME, this.voice).find((card) => card.id === playerId)?.played ?? null,
      bestWith: people(mates, true),
      worstAgainst: people(rivals, false),
      matches: matches.slice(0, 20),
    };
  }

  // ---- Lobbies ------------------------------------------------------------

  activeLobbies(): Lobby[] {
    return [...this.lobbies.values()];
  }

  lobby(id: string): Lobby {
    const lobby = this.lobbies.get(id);
    if (!lobby) throw new LobbyError('This lobby is closed.');
    return lobby;
  }

  lobbyOf(playerId: string): Lobby | null {
    return this.activeLobbies().find((lobby) => lobby.members.includes(playerId)) ?? null;
  }

  create(hostId: string, settings: Partial<LobbySettings> = {}): Lobby {
    if (this.lobbyOf(hostId)) throw new LobbyError("You're already in a lobby. Leave it first.");
    const lobby = createLobby(randomBytes(4).toString('hex'), GAME, hostId, settings, Date.now());
    this.commit(lobby, null);
    return lobby;
  }

  /** A fresh lobby with everyone from a finished match who is free. */
  playAgain(matchId: number, actor: Actor): Lobby {
    const match = this.store.match(matchId);
    if (match?.status !== 'done') throw new LobbyError("That match isn't finished.");
    const lobby = this.create(actor.id);
    const members = match.lines.map((line) => line.playerId).filter((id) => id !== actor.id && !this.lobbyOf(id));
    return this.commit({ ...lobby, members: [actor.id, ...members] }, lobby);
  }

  act(id: string, actor: Actor, action: LobbyAction): Lobby {
    const lobby = this.lobby(id);
    if (action.type === 'join') {
      const other = this.lobbyOf(actor.id);
      if (other && other.id !== id) throw new LobbyError("You're already in another lobby. Leave it first.");
    }
    return this.commit(applyAction(lobby, action, this.context(actor)), lobby);
  }

  /** Adds the players sitting in voice. Someone new has to join by themselves once. Returns how many joined. */
  fillFromVoice(id: string, actor: Actor): number {
    const lobby = this.lobby(id);
    if (actor.id !== lobby.hostId && !actor.admin) throw new LobbyError('Only the host can do that.');
    if (lobby.status !== 'open') throw new LobbyError('Teams are already being made.');
    const joining = this.players().filter((card) => card.inVoice && plays(card) && !this.lobbyOf(card.id)).map((card) => card.id);
    if (joining.length > 0) this.commit({ ...lobby, members: [...lobby.members, ...joining] }, lobby);
    return joining.length;
  }

  private context(actor: Actor): Context {
    return {
      actorId: actor.id,
      isAdmin: actor.admin,
      now: Date.now(),
      player: (id) => {
        const player = this.store.player(id);
        return { id, elo: this.store.rating(id, GAME).elo, roles: player?.roles ?? [], prefer: player?.prefer, avoid: player?.avoid };
      },
      mapPool: this.content.pool().maps,
      lastMap: this.store.lastMap(GAME),
      random: Math.random,
    };
  }

  /** Saves the new state and does whatever has to happen because of it. */
  private commit(next: Lobby, previous: Lobby | null): Lobby {
    if (next === previous) return next;
    let finished: MatchSummary | null = null;

    // A map just got its score. This comes first, so the next map starts from the new Elo.
    const played = previous?.status === 'live' ? next.maps[currentMap(previous)] : undefined;
    if (played?.score) {
      this.store.finishMatch(played.matchId!, played.score, Date.now());
      finished = this.store.match(played.matchId!);
    }
    if (next.status === 'live' && next.matchId === null) {
      const matchId = this.store.startMatch(next, Date.now());
      const at = currentMap(next);
      next = { ...next, matchId, maps: next.maps.map((map, i) => (i === at ? { ...map, matchId } : map)) };
    }
    // Restarted or cancelled mid-game: that game never happened. Finished maps still count.
    if (previous?.matchId && next.status !== 'live' && next.status !== 'finished') this.store.dropLiveMatch(previous.matchId);

    if (isActive(next)) this.lobbies.set(next.id, next);
    else this.lobbies.delete(next.id);
    this.store.saveLobby(next, isActive(next));

    this.emit('lobby', next, previous);
    if (finished) {
      this.emit('players');
      this.emit('match', finished, 'finished');
    }
    return next;
  }

  private tick() {
    const now = Date.now();
    for (const lobby of this.activeLobbies()) {
      if (lobby.deadline === null || now < lobby.deadline) continue;
      try {
        this.commit(applyTimeout(lobby, this.context({ id: '', admin: false })), lobby);
      } catch (error) {
        console.error(`Lobby ${lobby.id} could not move on:`, error);
      }
    }
  }

  // ---- Matches ------------------------------------------------------------

  /** The series decides what's played next from its scores, so they stay put until it's over. */
  private needSeriesOver(matchId: number) {
    if (this.activeLobbies().some((lobby) => lobby.maps.some((map) => map.matchId === matchId && map.score))) {
      throw new LobbyError('This series is still being played. Change the result once it ends.');
    }
  }

  setVoid(matchId: number, isVoid: boolean) {
    this.needSeriesOver(matchId);
    this.store.setVoid(matchId, isVoid);
    this.emit('players');
    const match = this.store.match(matchId);
    if (match) this.emit('match', match, 'edited');
  }

  correctScore(matchId: number, score: [number, number]) {
    if (this.store.match(matchId)?.status !== 'done') throw new LobbyError('Only finished matches can be corrected.');
    this.needSeriesOver(matchId);
    this.store.finishMatch(matchId, score, Date.now());
    this.emit('players');
    this.emit('match', this.store.match(matchId)!, 'edited');
  }

  /** The "Check now" buttons on the site and in Discord share this. */
  async checkNow(matchId: number): Promise<boolean> {
    if (Date.now() - (this.asked.get(matchId) ?? 0) < ASK_AGAIN_MS) throw new LobbyError('Just checked. Give it a few seconds.');
    this.asked.set(matchId, Date.now());
    return this.checkMatches(matchId);
  }

  /** Looks for finished games in everyone's custom match history. */
  async checkMatches(force: number | null = null): Promise<boolean> {
    if (!this.stats.enabled) return false;
    const now = Date.now();
    let found = false;
    for (const match of this.store.matchesToCheck(GAME, now - SCOREBOARD_WINDOW_MS)) {
      if (force !== null ? match.id !== force : now - match.startedAt < FIRST_CHECK_MS) continue;
      if (this.checking.has(match.id)) continue;
      this.checking.add(match.id);
      try {
        found = (await this.checkMatch(match)) || found;
      } catch (error) {
        console.warn(`Could not check match ${match.id}:`, (error as Error).message);
      } finally {
        this.checking.delete(match.id);
      }
    }
    return found;
  }

  private async checkMatch(match: MatchSummary): Promise<boolean> {
    const accounts = new Map(this.store.accounts(GAME).map((account) => [account.playerId, account]));
    const linked = match.lines.filter((line) => accounts.has(line.playerId));
    if (linked.length === 0) return false;
    // A different player each time, in case one of them has a private or stale history.
    const account = accounts.get(linked[this.rotation++ % linked.length]!.playerId)!;

    for (const external of await this.stats.customGames(account.puuid, account.region)) {
      if (this.store.hasExternalMatch(GAME, external.id)) continue;
      const result = lineUp(match, external, new Map([...accounts].map(([id, a]) => [id, a.puuid])));
      if (!result) continue;
      // Someone may have entered the score, or restarted the lobby, while we waited.
      const current = this.store.match(match.id);
      if (!current) return false;
      this.store.attachScoreboard(match.id, { id: external.id, map: external.map }, result.stats);

      const lobby = this.activeLobbies().find((l) => l.matchId === match.id);
      if (lobby && current.status === 'live') {
        this.commit(finishMap(lobby, result.score), lobby);
      } else {
        this.emit('players');
        this.emit('match', this.store.match(match.id)!, 'scoreboard');
      }
      return true;
    }
    return false;
  }

  /** Ranks drift, so refresh one person every few minutes. */
  private async refreshOldestRank() {
    const oldest = this.store.accounts(GAME)[0];
    if (!this.stats.enabled || !oldest || Date.now() - oldest.updatedAt < RANK_REFRESH_MS) return;
    const save = (rank: { tier: number; rr: number; peakTier: number }) =>
      this.store.saveAccount(GAME, {
        ...oldest,
        ...rank,
        tierName: tierName(rank.tier),
        peakTierName: tierName(rank.peakTier),
        updatedAt: Date.now(),
      });
    try {
      save(await this.stats.rank(oldest.puuid, oldest.region));
      this.emit('players');
    } catch (error) {
      save(oldest); // Try the others first, then come back to this one.
      console.warn(`Could not refresh the rank of ${oldest.handle}:`, (error as Error).message);
    }
  }

  /** What people play in Valorant itself, one person at a time. New accounts go first. */
  async refreshAgents() {
    const now = Date.now();
    if (!this.stats.enabled || now - this.lastAgents < AGENTS_EVERY_MS - 1000) return;
    const next = this.store.oldestAgents(GAME, now - RANK_REFRESH_MS);
    if (!next) return;
    this.lastAgents = now;
    // Counts as done until it fails, so a slow answer doesn't get asked for twice.
    this.store.saveAgents(GAME, next.puuid, now);
    try {
      this.store.saveAgents(GAME, next.puuid, now, await this.stats.agents(next.puuid, next.region, this.content.acts()[0] ?? null));
      this.emit('players');
    } catch (error) {
      this.store.saveAgents(GAME, next.puuid, now - RANK_REFRESH_MS + AGENTS_RETRY_MS);
      console.warn(`Could not look up the agents of ${this.store.player(next.playerId)?.name}:`, (error as Error).message);
    }
  }
}

function mostPlayedRole(agents: { agent: string; games: number }[], roleOf: Map<string, Role>): Role | null {
  const games = new Map<Role, number>();
  for (const { agent, games: n } of agents) {
    const role = roleOf.get(agent);
    if (role) games.set(role, (games.get(role) ?? 0) + n);
  }
  return [...games].sort(([, a], [, b]) => b - a)[0]?.[0] ?? null;
}

export function wonBy(match: MatchSummary, team: TeamIndex): boolean {
  return match.score !== null && match.score[team] > match.score[team === 0 ? 1 : 0];
}

/**
 * Decides whether a custom game from someone's history is this match, and who is who.
 * Returns null unless it clearly is: right time, same people, same teams.
 */
export function lineUp(
  match: MatchSummary,
  external: ExternalMatch,
  puuids: Map<string, string>,
): { score: [number, number]; stats: Map<string, LineStats> } | null {
  // Started before the teams were locked: that's an earlier game with the same people.
  // Map 2 can begin before map 1's result gets here, so a series counts from its first map.
  if (external.startedAt < (match.series?.startedAt ?? match.startedAt) - 5 * 60_000) return null;
  // Every map in a series is different, which tells its games apart.
  if (match.series && external.map !== null && external.map !== match.map) return null;
  // Abandoned after a few rounds, for example because someone disconnected.
  if (Math.max(external.score.Red, external.score.Blue) < 13) return null;

  const byPuuid = new Map(external.players.map((player) => [player.puuid, player]));
  const linked = match.lines.filter((line) => puuids.has(line.playerId));
  const present = linked.filter((line) => byPuuid.has(puuids.get(line.playerId)!));
  if (present.length < Math.min(4, match.lines.length) || present.length < linked.length * 0.8) return null;

  const onRed = (line: { playerId: string }) => byPuuid.get(puuids.get(line.playerId)!)!.side === 'Red';
  const agree = present.filter((line) => (line.team === 0) === onRed(line)).length;
  const firstIsRed = agree * 2 > present.length;
  // Players on the wrong side mean these aren't the teams we made.
  if (Math.max(agree, present.length - agree) < present.length * 0.8) return null;

  const stats = new Map<string, LineStats>();
  const claimed = new Set<string>();
  for (const line of present) {
    const player = byPuuid.get(puuids.get(line.playerId)!)!;
    claimed.add(player.puuid);
    stats.set(line.playerId, toStats(player));
  }
  // One person without a linked account on a team can only be the one name left over.
  for (const team of [0, 1] as const) {
    const side = (team === 0) === firstIsRed ? 'Red' : 'Blue';
    const missing = match.lines.filter((line) => line.team === team && !stats.has(line.playerId));
    const unknown = external.players.filter((player) => player.side === side && !claimed.has(player.puuid));
    if (missing.length === 1 && unknown.length === 1) stats.set(missing[0]!.playerId, toStats(unknown[0]!));
  }
  const score: [number, number] = firstIsRed ? [external.score.Red, external.score.Blue] : [external.score.Blue, external.score.Red];
  return { score, stats };
}

function toStats(player: ExternalMatch['players'][number]): LineStats {
  const { agent, kills, deaths, assists, acs, adr, hs, firstKills } = player;
  return { agent, kills, deaths, assists, acs, adr, hs, firstKills };
}
