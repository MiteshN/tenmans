// The heart of Tenmans. The website and the Discord bot both call this class, and both
// listen to its events, so a pick made in one shows up in the other straight away.

import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type {
  Act,
  Award,
  Bet,
  LadderRow,
  Lobby,
  LobbyAction,
  LobbySettings,
  MatchSummary,
  Night,
  PlayerCard,
  Predictor,
  Profile,
  ProfileMate,
  Role,
  TeamIndex,
  Versus,
  VersusSide,
} from '../shared/types.ts';
import { BETTING_MS, checkBet, predictors, START_POINTS, toBet } from './core/bets.ts';
import { seedElo } from './core/elo.ts';
import { applyAction, applyTimeout, createLobby, currentMap, finishMap, isActive, LOBBY_SIZE, LobbyError, plays, swapPlayer, type Context } from './core/lobby.ts';
import { awards, nights } from './core/recap.ts';
import { rolesPlayed } from './core/roles.ts';
import type { AccountRow, Choices, LineStats, Store } from './db.ts';
import type { GameContent } from './stats/content.ts';
import { parseRiotId, StatsError, tierName, type ExternalMatch, type ExternalRank, type StatsProvider } from './stats/provider.ts';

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
/** Anyone can refresh anyone, but not so often that looking for match results has to wait. */
const REFRESH_AGAIN_MS = 5 * 60_000;
const REFRESHES_A_MINUTE = 4;
/** Older games get their kills one at a time, in the background. */
const FIGHTS_EVERY_MS = 60_000;
const FIGHTS_RETRY_MS = 10 * 60_000;
/** How long a lobby can sit there without anyone touching it. People open one in the afternoon for the evening. */
const QUIET_OPEN_MS = 4 * 60 * 60_000;
const QUIET_LIVE_MS = 12 * 60 * 60_000;
/** The host can't tag everyone over and over. */
const CALL_AGAIN_MS = 5 * 60_000;
/** A night is over when nobody has played for this long. */
const NIGHT_OVER_MS = 45 * 60_000;
/** Older nights than this are old news, for example after the site was off for a while. */
const NEWS_MS = 8 * 60 * 60_000;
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
  bets: [matchId: number];
  /** A night of games is over. */
  night: [night: Night];
  /** An act ended, with its final standings. */
  act: [act: Act, ladder: LadderRow[], awards: Award[]];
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
  private called = new Map<string, number>();
  /** When someone last asked for each Riot account to be refreshed. */
  private refreshed = new Map<string, number>();
  /** Older games whose kills were looked up, found or not. */
  private filled = new Set<number>();
  private fillAgain = 0;

  constructor(store: Store, stats: StatsProvider, content: GameContent) {
    super();
    this.store = store;
    this.stats = stats;
    this.content = content;
    // Lobbies from before they kept track of this count as touched just now.
    for (const lobby of store.activeLobbies()) this.lobbies.set(lobby.id, { ...lobby, touchedAt: lobby.touchedAt ?? Date.now() });
  }

  start() {
    // An update may have changed how Elo works.
    this.store.replay(GAME);
    this.timers.push(
      setInterval(() => this.tick(), TICK_MS),
      setInterval(() => void this.checkMatches(), CHECK_EVERY_MS),
      setInterval(() => void this.refreshOldestRank(), 5 * 60_000),
      setInterval(() => void this.refreshAgents(), AGENTS_EVERY_MS),
      setInterval(() => void this.fillFights(), FIGHTS_EVERY_MS),
      setInterval(() => this.checkRecaps(), 60_000),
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
    return this.store.cards(GAME, this.voice).map((card) => {
      const playedRoles = rolesPlayed(card.played?.agents ?? card.customAgents, roleOf);
      const roles = [...new Set([...playedRoles, ...card.roles])];
      return {
        ...card,
        playedRoles,
        roles,
        position: roles[0] ?? null,
        played: card.played && { ...card.played, agents: card.played.agents.slice(0, CARD_AGENTS) },
        customAgents: card.customAgents.slice(0, CARD_AGENTS),
      };
    });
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

  setPings(playerId: string, on: boolean) {
    this.store.setPings(playerId, on);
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

  /** Two people's record with and against each other. */
  versus(firstId: string, secondId: string): Versus | null {
    const cards = this.players();
    const [a, b] = [firstId, secondId].map((id) => cards.find((card) => card.id === id));
    if (!a || !b || a === b) return null;
    const matches = this.store.matches({ game: GAME, playerId: a.id, limit: 10_000 }).filter((match) => match.lines.some((line) => line.playerId === b.id));
    const lineOf = (match: MatchSummary, id: string) => match.lines.find((line) => line.playerId === id)!;
    const facing = matches.filter((match) => lineOf(match, a.id).team !== lineOf(match, b.id).team);
    const together = matches.filter((match) => !facing.includes(match));
    const duels = this.store.duels(facing.map((match) => match.id));
    const side = (id: string): VersusSide => {
      const lines = facing.map((match) => lineOf(match, id));
      const counted = lines.filter((line) => line.clutches !== null);
      const rated = lines.filter((line) => line.acs !== null);
      const sum = (key: 'acs' | 'adr' | 'kills' | 'deaths') => rated.reduce((total, line) => total + line[key]!, 0);
      const none = rated.length === 0;
      return {
        wins: facing.filter((match) => wonBy(match, lineOf(match, id).team)).length,
        acs: none ? null : sum('acs') / rated.length,
        adr: none ? null : sum('adr') / rated.length,
        kd: none ? null : sum('kills') / Math.max(1, sum('deaths')),
        mvps: facing.filter((match) => match.mvp === id).length,
        kills: counted.length === 0 ? null : (duels.find((duel) => duel.killer === id && (duel.victim === a.id || duel.victim === b.id))?.kills ?? 0),
        clutches: counted.length === 0 ? null : counted.reduce((total, line) => total + line.clutches!.length, 0),
      };
    };
    return {
      players: [a, b],
      against: [side(a.id), side(b.id)],
      together: { games: together.length, wins: together.filter((match) => wonBy(match, lineOf(match, a.id).team)).length },
      matches: matches.slice(0, 30),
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
    if (action.type === 'swap') {
      const player = this.store.player(action.in);
      if (!player) throw new LobbyError("That player doesn't exist.");
      const other = this.lobbyOf(action.in);
      if (other && other.id !== id) throw new LobbyError(`${player.name} is in another lobby.`);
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

  /** Free people who want to be tagged when a lobby needs them. */
  wantPings(): string[] {
    return this.players().filter((card) => card.pings && !this.lobbyOf(card.id)).map((card) => card.id);
  }

  /** The host asks for more players. Throws if they just did. */
  callPlayers(id: string, actor: Actor): { lobby: Lobby; ids: string[]; missing: number } {
    const lobby = this.lobby(id);
    if (actor.id !== lobby.hostId && !actor.admin) throw new LobbyError('Only the host can do that.');
    const missing = LOBBY_SIZE - lobby.members.length;
    if (lobby.status !== 'open' || missing <= 0) throw new LobbyError("You've already got ten.");
    const wait = (this.called.get(id) ?? 0) + CALL_AGAIN_MS - Date.now();
    if (wait > 0) throw new LobbyError(`People just got tagged. You can ask again in ${Math.ceil(wait / 60_000)} min.`);
    this.markCalled(id);
    return { lobby, ids: this.wantPings(), missing };
  }

  /** Opening a lobby tags people too, so the host shouldn't do it again right after. */
  markCalled(id: string) {
    this.called.set(id, Date.now());
  }

  private context(actor: Actor): Context {
    // Only worked out when teams get made.
    let roles: Map<string, Role[]> | null = null;
    return {
      actorId: actor.id,
      isAdmin: actor.admin,
      now: Date.now(),
      player: (id) => {
        const player = this.store.player(id);
        roles ??= new Map(this.players().map((card) => [card.id, card.roles]));
        return { id, elo: this.store.rating(id, GAME).elo, roles: roles.get(id) ?? [], prefer: player?.prefer, avoid: player?.avoid };
      },
      mapPool: this.content.pool().maps,
      lastMap: this.store.lastMap(GAME),
      random: Math.random,
    };
  }

  /** Saves the new state and does whatever has to happen because of it. */
  private commit(next: Lobby, previous: Lobby | null): Lobby {
    if (next === previous) return next;
    next = { ...next, touchedAt: Date.now() };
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
    // Someone came in for someone else during the game.
    if (next.status === 'live' && previous?.matchId && next.matchId === previous.matchId && next.teams !== previous.teams) this.store.reseat(next.matchId, next);
    // Restarted or cancelled mid-game: that game never happened. Finished maps still count.
    if (previous?.matchId && next.status !== 'live' && next.status !== 'finished') this.store.dropLiveMatch(previous.matchId);

    if (isActive(next)) this.lobbies.set(next.id, next);
    else {
      this.lobbies.delete(next.id);
      this.called.delete(next.id);
    }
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
      if (this.closeIfQuiet(lobby, now)) continue;
      if (lobby.deadline === null || now < lobby.deadline) continue;
      try {
        this.commit(applyTimeout(lobby, this.context({ id: '', admin: false })), lobby);
      } catch (error) {
        console.error(`Lobby ${lobby.id} could not move on:`, error);
      }
    }
  }

  /** Nobody can start a new lobby while they're stuck in an old one. */
  private closeIfQuiet(lobby: Lobby, now: number): boolean {
    const limit = lobby.status === 'open' ? QUIET_OPEN_MS : lobby.status === 'live' ? QUIET_LIVE_MS : Infinity;
    if (now - lobby.touchedAt < limit) return false;
    // A score nobody argued with all night is good enough.
    if (lobby.status === 'live' && lobby.report) this.commit(finishMap(lobby, lobby.report.score), lobby);
    else this.commit({ ...lobby, status: 'cancelled', deadline: null, quiet: true }, lobby);
    return true;
  }

  // ---- Predictions --------------------------------------------------------

  /** When predictions for a live game close. Null for any other game. */
  betsUntil(matchId: number): number | null {
    const match = this.store.match(matchId);
    return match?.status === 'live' ? match.startedAt + BETTING_MS : null;
  }

  bets(matchId: number): Bet[] {
    return this.store.bets(GAME, matchId).map(toBet);
  }

  predictors(): Predictor[] {
    return predictors(this.store.bets(GAME));
  }

  /** What someone has, and how much of it isn't on a game yet. */
  points(playerId: string): { points: number; free: number } {
    const person = this.predictors().find((p) => p.playerId === playerId);
    return person ? { points: person.points, free: person.points - person.riding } : { points: START_POINTS, free: START_POINTS };
  }

  /** Returns the match if this person can still predict it. */
  canBet(matchId: number, playerId: string): MatchSummary {
    const match = this.store.match(matchId);
    if (match?.status !== 'live' || Date.now() > match.startedAt + BETTING_MS) throw new LobbyError('Predictions for this game are closed.');
    if (match.lines.some((line) => line.playerId === playerId)) throw new LobbyError("You're playing in this one, so you can't predict it.");
    return match;
  }

  bet(matchId: number, playerId: string, team: unknown, stake: unknown): Bet {
    const match = this.canBet(matchId, playerId);
    const before = this.bets(matchId).find((bet) => bet.playerId === playerId);
    const bet = { team, stake };
    checkBet(bet, this.points(playerId).free + (before?.stake ?? 0));
    const chance = bet.team === 0 ? match.winChance : 1 - match.winChance;
    this.store.placeBet(matchId, playerId, bet.team, bet.stake, chance, Date.now());
    this.emit('bets', matchId);
    return this.bets(matchId).find((placed) => placed.playerId === playerId)!;
  }

  // ---- Recaps -------------------------------------------------------------

  /** The night a match was played in. */
  night(matchId: number): Night | null {
    const games = nights(this.store.timeline(GAME)).find((night) => night.some((game) => game.id === matchId));
    if (!games) return null;
    const matches = this.store.finished(GAME, games[0]!.endedAt, games.at(-1)!.endedAt + 1);
    return { matches, awards: this.awards(matches, 'night') };
  }

  actAwards(act: Act): Award[] {
    return this.awards(this.store.finished(GAME, act.start, act.end), 'act');
  }

  private awards(matches: MatchSummary[], period: 'night' | 'act'): Award[] {
    return awards(matches, period, this.store.duels(matches.map((match) => match.id)));
  }

  /** Looks whether a night or an act just ended, and tells everyone once. */
  checkRecaps(now = Date.now()) {
    const busy = this.activeLobbies().some((lobby) => lobby.status !== 'open' || now - lobby.touchedAt < NIGHT_OVER_MS);
    if (busy) return;

    const last = nights(this.store.timeline(GAME)).at(-1);
    const end = last?.at(-1);
    if (last && end && last.length > 1 && now - end.endedAt > NIGHT_OVER_MS && now - end.endedAt < NEWS_MS && this.store.setting('recapNight') !== end.id) {
      this.store.setSetting('recapNight', end.id);
      this.emit('night', this.night(end.id)!);
    }

    const ended = this.content.acts()[1];
    if (!ended) return;
    const done = this.store.setting<string>('recapAct');
    if (done === ended.id) return;
    this.store.setSetting('recapAct', ended.id);
    const ladder = this.store.ladder(GAME, ended.start, ended.end);
    // The first time there's nothing to compare with, so it could be weeks old.
    if (done !== null && ladder.length > 0) this.emit('act', ended, ladder, this.actAwards(ended));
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

  /** An admin says who really played. */
  fixPlayer(matchId: number, out: string, incoming: string) {
    const match = this.store.match(matchId);
    if (match?.status !== 'done') throw new LobbyError('Only finished matches can be corrected.');
    if (!match.lines.some((line) => line.playerId === out)) throw new LobbyError("They weren't in this match.");
    if (match.lines.some((line) => line.playerId === incoming)) throw new LobbyError('They already have a spot in this match.');
    if (!this.store.player(incoming)) throw new LobbyError("That player doesn't exist.");
    this.store.swapLine(matchId, out, incoming);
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
      let lobby = this.activeLobbies().find((l) => l.matchId === match.id);
      for (const { out, in: incoming } of result.standIns) {
        // In the lobby too, so they're on the team for the next map.
        const other = this.lobbyOf(incoming);
        if (lobby && (!other || other.id === lobby.id)) lobby = this.commit(swapPlayer(lobby, out, incoming, this.context({ id: '', admin: true })), lobby);
        else this.store.swapLine(match.id, out, incoming);
      }
      this.store.attachScoreboard(match.id, { id: external.id, map: external.map }, result.stats, result.playedAs);
      this.store.saveFights(match.id, external.fights, result.who);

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
    try {
      this.saveRank(oldest, await this.stats.rank(oldest.puuid, oldest.region));
      this.emit('players');
    } catch (error) {
      this.saveRank(oldest, oldest); // Try the others first, then come back to this one.
      console.warn(`Could not refresh the rank of ${oldest.handle}:`, (error as Error).message);
    }
  }

  /** Elo stays as it is: that comes from 10-mans. */
  private saveRank(account: AccountRow, { tier, rr, peakTier }: ExternalRank) {
    // Unlinked, or switched to another account, while the answer was on its way.
    if (!this.store.accounts(GAME).some((a) => a.playerId === account.playerId && a.puuid === account.puuid)) return;
    this.store.saveAccount(GAME, { ...account, tier, rr, peakTier, tierName: tierName(tier), peakTierName: tierName(peakTier), updatedAt: Date.now() });
  }

  /** Someone wants a player's rank, agents and maps up to date now, instead of when it's their turn. */
  async refreshPlayer(playerId: string) {
    const account = this.store.accounts(GAME).find((a) => a.playerId === playerId);
    if (!this.stats.enabled) throw new StatsError("Rank lookup isn't set up on this server yet.");
    if (!account) throw new StatsError('There is no Riot ID linked to look up.');
    const now = Date.now();
    const { puuid, region } = account;
    const wait = Math.ceil(((this.refreshed.get(puuid) ?? 0) + REFRESH_AGAIN_MS - now) / 60_000);
    if (wait > 0) throw new StatsError(`You can refresh this again in ${wait} ${wait === 1 ? 'minute' : 'minutes'}.`);
    if ([...this.refreshed.values()].filter((at) => now - at < 60_000).length >= REFRESHES_A_MINUTE) {
      throw new StatsError('A lot of profiles are being refreshed right now. Try again in a minute.');
    }
    this.refreshed.set(puuid, now);
    this.lastAgents = now; // Takes the place of the next turn.
    try {
      this.saveRank(account, await this.stats.rank(puuid, region));
      this.store.saveAgents(GAME, puuid, now, await this.stats.agents(puuid, region, this.content.acts()[0] ?? null));
    } catch (error) {
      this.refreshed.set(puuid, now - REFRESH_AGAIN_MS + 60_000);
      if (error instanceof StatsError) throw error;
      console.warn(`Could not refresh ${account.handle}:`, (error as Error).message);
      throw new StatsError("The Valorant stats service isn't answering right now. Try again in a minute.");
    } finally {
      this.emit('players');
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

  /** Kills, clutches and aces for a game from before they were kept. */
  async fillFights() {
    if (!this.stats.enabled || Date.now() < this.fillAgain) return;
    const next = this.store.withoutFights(GAME).find(({ id }) => !this.filled.has(id));
    const match = next && this.store.match(next.id);
    if (!match) return;
    const region = this.store.accounts(GAME).find((account) => match.lines.some((line) => line.playerId === account.playerId))?.region;
    this.filled.add(match.id);
    if (!region) return;
    try {
      const external = await this.stats.match(next.externalId, region);
      if (external) this.store.saveFights(match.id, external.fights, whoPlayed(match, external));
    } catch (error) {
      this.filled.delete(match.id);
      this.fillAgain = Date.now() + FIGHTS_RETRY_MS;
      console.warn(`Could not look up the kills of match ${match.id}:`, (error as Error).message);
    }
  }
}

/** Finds everyone again in a game whose scoreboard is already here, whatever they linked or got corrected since. */
export function whoPlayed(match: MatchSummary, external: ExternalMatch): Map<string, string> {
  const key = (line: { agent: string | null; kills: number | null; deaths: number | null; assists: number | null; acs: number | null }) =>
    [line.agent, line.kills, line.deaths, line.assists, line.acs].join();
  const who = new Map<string, string>();
  for (const line of match.lines) {
    const same = external.players.filter((player) => key(player) === key(line));
    if (same.length === 1) who.set(same[0]!.puuid, line.playerId);
  }
  return who;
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
): {
  score: [number, number];
  stats: Map<string, LineStats>;
  /** People we know who played in someone else's spot. */
  standIns: { out: string; in: string }[];
  /** Spots filled by an account nobody has linked: their own other account, or someone new. */
  playedAs: Map<string, string>;
  /** Which player each account in the game counts for. */
  who: Map<string, string>;
} | null {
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
  const who = new Map<string, string>();
  const claim = (playerId: string, player: ExternalMatch['players'][number]) => {
    stats.set(playerId, toStats(player));
    who.set(player.puuid, playerId);
  };
  for (const line of present) claim(line.playerId, byPuuid.get(puuids.get(line.playerId)!)!);
  const owners = new Map([...puuids].map(([id, puuid]) => [puuid, id]));
  const standIns: { out: string; in: string }[] = [];
  const playedAs = new Map<string, string>();
  for (const team of [0, 1] as const) {
    const side = (team === 0) === firstIsRed ? 'Red' : 'Blue';
    // People whose account should have been there come first: someone took their spot.
    const missing = match.lines
      .filter((line) => line.team === team && !stats.has(line.playerId))
      .sort((a, b) => Number(puuids.has(b.playerId)) - Number(puuids.has(a.playerId)));
    const extra = external.players.filter((player) => player.side === side && !who.has(player.puuid));
    for (const player of extra.filter((p) => owners.has(p.puuid))) {
      const out = missing.shift();
      if (!out) break;
      const incoming = owners.get(player.puuid)!;
      standIns.push({ out: out.playerId, in: incoming });
      claim(incoming, player);
    }
    // With one spot and one name left over, they can only belong together.
    const unknown = extra.filter((player) => !owners.has(player.puuid));
    if (missing.length === 1 && unknown.length === 1) {
      const [line, player] = [missing[0]!, unknown[0]!];
      claim(line.playerId, player);
      if (puuids.has(line.playerId)) playedAs.set(line.playerId, player.handle);
    }
  }
  const score: [number, number] = firstIsRed ? [external.score.Red, external.score.Blue] : [external.score.Blue, external.score.Red];
  return { score, stats, standIns, playedAs, who };
}

function toStats(player: ExternalMatch['players'][number]): LineStats {
  const { agent, kills, deaths, assists, acs, adr, hs, firstKills } = player;
  return { agent, kills, deaths, assists, acs, adr, hs, firstKills };
}
