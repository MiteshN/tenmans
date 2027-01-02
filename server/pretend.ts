// Made-up friends who join, draft, vote and play. The demo and the test mode use them; a real server never loads this.

import type { Act, AgentInfo, Lobby, MatchSummary, Role } from '../shared/types.ts';
import type { Actor, App } from './app.ts';
import { STAKES } from './core/bets.ts';
import { ACS_PER_ELO, ROLE_ACS, seedElo, winChance } from './core/elo.ts';
import type { Fights } from './core/fights.ts';
import { LOBBY_SIZE, mapStep, remainingMaps, turnOf, undrafted } from './core/lobby.ts';
import type { Store } from './db.ts';
import type { GameContent } from './stats/content.ts';
import { HenrikStats } from './stats/henrik.ts';
import { StatsError, tierName, type ExternalMatch, type ExternalPlayer, type Played, type StatsProvider } from './stats/provider.ts';

export type Friend = { id: string; name: string; tier: number; peak: number; skill: number; roles: Role[]; agents: string[] };

const friend = (name: string, tier: number, peak: number, skill: number, roles: Role[], agents: string[]): Friend => ({
  id: name.toLowerCase(), name, tier, peak, skill, roles, agents,
});
export const FRIENDS: Friend[] = [
  friend('Kai', 19, 21, 1330, ['Duelist'], ['Jett', 'Raze', 'Neon']),
  friend('Rhea', 20, 20, 1390, ['Controller', 'Sentinel'], ['Omen', 'Clove', 'Cypher']),
  friend('Dex', 22, 24, 1450, ['Duelist', 'Initiator'], ['Reyna', 'Jett', 'Fade']),
  friend('Moss', 16, 18, 1240, ['Initiator'], ['Sova', 'Gekko', 'Skye']),
  friend('Juno', 17, 17, 1200, ['Sentinel'], ['Killjoy', 'Vyse', 'Deadlock']),
  friend('Pip', 11, 13, 1010, ['Controller'], ['Brimstone', 'Viper', 'Clove']),
  friend('Nova', 18, 19, 1310, ['Initiator', 'Duelist'], ['Breach', 'KAY/O', 'Phoenix']),
  friend('Sol', 14, 15, 1130, ['Sentinel', 'Controller'], ['Sage', 'Harbor', 'Chamber']),
  friend('Wren', 21, 21, 1360, ['Controller'], ['Astra', 'Omen', 'Viper']),
  friend('Ace', 9, 12, 930, ['Duelist'], ['Phoenix', 'Reyna', 'Iso']),
  friend('Tam', 13, 14, 1120, [], ['Skye', 'Sage', 'Yoru']),
  friend('Briar', 15, 18, 1180, ['Sentinel', 'Initiator'], ['Cypher', 'Fade', 'Tejo']),
  friend('Otto', 0, 16, 1070, ['Initiator'], ['Breach', 'Sova', 'Gekko']),
  friend('Lux', 12, 12, 1040, ['Duelist', 'Controller'], ['Waylay', 'Neon', 'Omen']),
];
/** Who they'd like on their team, and who they'd rather not have. Yours are left for you to set. */
const WISHES: Record<string, { prefer?: string; avoid?: string }> = {
  rhea: { prefer: 'kai', avoid: 'ace' },
  dex: { prefer: 'nova', avoid: 'juno' },
  moss: { prefer: 'juno' },
  juno: { prefer: 'moss', avoid: 'dex' },
  pip: { avoid: 'dex' },
  nova: { prefer: 'dex' },
  sol: { avoid: 'ace' },
  wren: { prefer: 'rhea', avoid: 'tam' },
  ace: { prefer: 'dex' },
  briar: { prefer: 'moss' },
  otto: { avoid: 'pip' },
  lux: { prefer: 'kai', avoid: 'otto' },
};

// The same history every time, so screenshots and bug reports match.
let seed = 20261231;
export const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
export const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;
export const shuffled = <T>(items: T[]): T[] =>
  items.map((item) => [random(), item] as const).sort(([a], [b]) => a - b).map(([, item]) => item);
const find = (id: string) => FRIENDS.find((f) => f.id === id);
const skill = (id: string) => find(id)?.skill ?? 1000;

export function playGame(teams: [string[], string[]], agentInfo: (name: string) => AgentInfo | undefined) {
  const mean = (team: string[]) => team.reduce((sum, id) => sum + skill(id), 0) / team.length;
  const firstWins = random() < winChance(mean(teams[0]), mean(teams[1]));
  const close = random();
  const low = close > 0.85 ? 12 : Math.floor(3 + random() * 9);
  const high = low === 12 ? 14 : 13;
  const score: [number, number] = firstWins ? [high, low] : [low, high];
  const rounds = high + low;
  const players = teams.flatMap((team, t) => {
    const taken = new Set<string>();
    return team.map((id): ExternalPlayer => {
      const [luck, aim] = [random(), random()];
      const agents = find(id)?.agents ?? ['Sage'];
      const name = agents.find((name, i) => !taken.has(name) && (random() < 0.65 || i === agents.length - 1)) ?? agents[0]!;
      taken.add(name);
      const agent = agentInfo(name);
      const form = (skill(id) - 1200) * ACS_PER_ELO + (agent ? ROLE_ACS[agent.role] : 0) + (luck - 0.5) * 150 + (score[t]! > score[1 - t]! ? 16 : -16);
      const acs = Math.round(Math.max(90, 205 + form));
      const kills = Math.max(3, Math.round((acs / 290) * rounds * (0.92 + aim * 0.16)));
      return {
        puuid: `puuid-${id}`, handle: `${id}#demo`, side: t === 0 ? 'Red' : 'Blue', agent: agent?.id ?? null, kills,
        deaths: Math.max(5, Math.round(rounds * (0.72 - form / 700) + random() * 3)),
        assists: Math.round(2 + random() * 9),
        acs, adr: Math.round(acs * 0.66), hs: 0.14 + random() * 0.2, firstKills: Math.round(random() * 4),
      };
    });
  });
  return { score, players, fights: madeUpFights(players, firstWins ? 'Red' : 'Blue') };
}

/** Kills that add up: everyone's own, spread over the other team. Some people just can't beat someone. Sets deaths to match. */
function madeUpFights(players: ExternalPlayer[], winner: 'Red' | 'Blue'): Fights {
  // Its own numbers from the scoreboard, so the rest of the made-up history stays the same.
  const key = players.reduce((sum, p, i) => sum + p.acs * (i + 3), 0);
  const roll = (n: number) => Math.abs(Math.sin(n * 127.1 + key * 3.7) * 43758.5453) % 1;
  const code = (id: string) => [...id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0);
  const rivalry = (a: string, b: string) => 0.65 + ((code(a) * 7 + code(b) * 11) % 19) / 16;
  const duels: Fights['duels'] = [];
  let n = 0;
  for (const killer of players) {
    const others = players.filter((p) => p.side !== killer.side);
    const weights = others.map((other) => other.deaths * rivalry(killer.puuid, other.puuid));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const kills = others.map(() => 0);
    for (let i = 0; i < killer.kills; i++) {
      let left = roll(n++) * total;
      const hit = weights.findIndex((weight) => (left -= weight) < 0);
      kills[Math.max(0, hit)]!++;
    }
    others.forEach((other, i) => kills[i]! > 0 && duels.push({ killer: killer.puuid, victim: other.puuid, kills: kills[i]! }));
  }
  for (const player of players) player.deaths = duels.filter((duel) => duel.victim === player.puuid).reduce((sum, duel) => sum + duel.kills, 0);
  const clutches: Fights['clutches'] = [];
  for (let i = 0; i < 4; i++) {
    const side = roll(n++) < 0.65 ? winner : winner === 'Red' ? 'Blue' : 'Red';
    const team = players.filter((p) => p.side === side);
    const [size, who] = [roll(n++), Math.floor(roll(n++) * 5)];
    if (roll(n++) < 0.75) clutches.push({ player: team[who]!.puuid, against: size < 0.62 ? 1 : size < 0.87 ? 2 : size < 0.97 ? 3 : 4 });
  }
  const able = players.filter((p) => p.kills >= 20 && duels.filter((duel) => duel.killer === p.puuid).length === 5);
  return { duels, clutches, aces: roll(n++) < 0.3 ? able.slice(0, 1).map((p) => p.puuid) : [] };
}

export const FAKE_ID = 'puuid-';

/** A believable act of ranked: mostly their favourite, plus something they don't bring to 10-mans. */
function madeUpAgents(names: string[], act: Act | null, content: GameContent): Played {
  // Its own numbers from the names, so the rest of the made-up history stays the same.
  const roll = (n: number) => ((names.join('').length * 37 + names[0]!.charCodeAt(1) * 13 + n * 53) % 100) / 100;
  const role = content.agents.find((agent) => agent.name === names[0])?.role;
  const extra = content.agents.filter((agent) => agent.role === role && !names.includes(agent.name));
  const all = [...names, extra[Math.floor(roll(9) * extra.length)]?.name];
  const agents = all
    .map((name, i) => {
      const games = Math.round([34, 15, 8, 4][i]! * (0.6 + roll(i) * 0.9));
      return {
        agent: content.agents.find((agent) => agent.name === name)?.id ?? '', games, wins: Math.round(games * (0.42 + roll(i + 4) * 0.2)),
        acs: Math.round(185 + roll(i + 2) * 65), kd: 0.85 + roll(i + 6) * 0.4,
      };
    })
    .filter((entry) => entry.agent && entry.games > 0)
    .sort((a, b) => b.games - a.games);
  const maps = content.pool().maps.map((map, i) => {
    const games = Math.round(3 + roll(i * 7 + map.length) * 17);
    return { map, games, wins: Math.round(games * (0.3 + roll(i * 3 + map.charCodeAt(0)) * 0.42)) };
  });
  return { queue: 'ranked', act: act?.name ?? null, games: agents.reduce((sum, entry) => sum + entry.games, 0), agents, maps };
}

/** Made-up results for made-up games. Riot IDs people type in are still looked up for real, if there's a key. */
export class PretendStats implements StatsProvider {
  readonly enabled = true;
  /** How long a pretend game lasts before its result shows up. */
  readonly gameMs: number;
  app: App | null = null;
  private findKey: () => string | null;
  private henrik: { key: string; stats: HenrikStats } | null = null;

  /** The key is asked for every time, so adding one doesn't need a restart. */
  constructor(gameMs: number, findKey: () => string | null) {
    this.gameMs = gameMs;
    this.findKey = findKey;
  }

  private real(): HenrikStats | null {
    const key = this.findKey();
    if (!key) return null;
    if (this.henrik?.key !== key) this.henrik = { key, stats: new HenrikStats(key) };
    return this.henrik.stats;
  }

  async account(name: string, tag: string) {
    const real = this.real();
    if (real) return real.account(name, tag);
    await new Promise((resolve) => setTimeout(resolve, 900));
    if (name.toLowerCase() === 'nobody') throw new StatsError(`Couldn't find ${name}#${tag}. Check the spelling, and make sure the account has played a recent game.`);
    return { puuid: `${FAKE_ID}${name}-${tag}`.toLowerCase(), handle: `${name}#${tag}`, region: 'na' };
  }
  async rank(puuid: string, region: string) {
    const real = this.real();
    if (real && !puuid.startsWith(FAKE_ID)) return real.rank(puuid, region);
    const made = FRIENDS.find((f) => puuid === FAKE_ID + f.id);
    return { tier: made?.tier ?? 15, rr: 42, peakTier: made?.peak ?? 17 };
  }
  async agents(puuid: string, region: string, act: Act | null) {
    const real = this.real();
    if (real && !puuid.startsWith(FAKE_ID)) return real.agents(puuid, region, act);
    const made = FRIENDS.find((f) => puuid === FAKE_ID + f.id);
    return madeUpAgents(made?.agents ?? ['Sova', 'Fade', 'Omen'], act, this.app!.content);
  }
  async mapPool() {
    return (await this.real()?.mapPool()) ?? null;
  }
  /** Made-up games have everything from the start. */
  async match() {
    return null;
  }
  /** Always made up, because the games are. */
  async customGames(): Promise<ExternalMatch[]> {
    const live = this.app?.activeLobbies().find((lobby) => lobby.status === 'live');
    const match = live?.matchId ? this.app!.store.match(live.matchId) : null;
    if (!live || !match || Date.now() - match.startedAt < this.gameMs) return [];
    const { score, players: made, fights } = playGame(live.teams, (name) => this.app!.content.agents.find((a) => a.name === name));
    // Whoever linked their own Riot ID shows up under it, like in a real game.
    const linked = new Map(this.app!.store.accounts('valorant').map((account) => [FAKE_ID + account.playerId, account.puuid]));
    const real = (puuid: string) => linked.get(puuid) ?? puuid;
    const players = made.map((player) => ({ ...player, puuid: real(player.puuid) }));
    const theirs: Fights = {
      duels: fights.duels.map((duel) => ({ ...duel, killer: real(duel.killer), victim: real(duel.victim) })),
      clutches: fights.clutches.map((clutch) => ({ ...clutch, player: real(clutch.player) })),
      aces: fights.aces.map(real),
    };
    return [{ id: `demo-${match.id}`, map: live.map, startedAt: match.startedAt, endedAt: Date.now(), score: { Red: score[0], Blue: score[1] }, players, fights: theirs }];
  }
}

/** Puts the friends in the database, with ranks, agents and people they like to play with. */
export function addFriends(store: Store, content: GameContent, now: number) {
  for (const f of FRIENDS) {
    store.savePlayer(f.id, f.name, null, now);
    store.saveAccount('valorant', {
      playerId: f.id, puuid: FAKE_ID + f.id, handle: `${f.name}#demo`, region: 'na', tier: f.tier, tierName: tierName(f.tier),
      rr: Math.floor(random() * 100), peakTier: f.peak, peakTierName: tierName(f.peak), updatedAt: Date.now(),
    });
    store.setSeed(f.id, 'valorant', seedElo(f.tier, f.peak));
    store.saveAgents('valorant', FAKE_ID + f.id, Date.now(), madeUpAgents(f.agents, content.acts()[0] ?? null, content));
  }
  for (const f of FRIENDS) store.setChoices(f.id, { roles: f.roles, agent: null, prefer: null, avoid: null, ...WISHES[f.id] });
}

/** Plays everyone `real` says no to, slowly enough to follow. */
export function runFriends(app: App, real: (id: string) => boolean, gameMs: number): NodeJS.Timeout {
  const last = new Map<string, number>();
  return setInterval(() => {
    for (const lobby of app.activeLobbies()) {
      const now = Date.now();
      const wait = lobby.status === 'open' ? 700 : lobby.status === 'voting' ? 900 : lobby.report ? 5000 : 2600;
      if (now - (last.get(lobby.id) ?? 0) < wait) continue;
      last.set(lobby.id, now);
      try {
        step(app, lobby, real, gameMs);
      } catch (error) {
        console.warn('Pretend player:', (error as Error).message);
      }
    }
  }, 200);
}

/** One of the friends who isn't playing predicts the game. */
function watch(app: App, match: MatchSummary, real: (id: string) => boolean) {
  if (app.betsUntil(match.id)! < Date.now()) return;
  const done = new Set(app.bets(match.id).map((bet) => bet.playerId));
  const watching = FRIENDS.filter((f) => !real(f.id) && !done.has(f.id) && !app.lobbyOf(f.id) && app.store.player(f.id));
  const stake = STAKES[Math.floor(Math.random() * 3)]!;
  const fan = watching[Math.floor(Math.random() * watching.length)];
  if (fan && app.points(fan.id).free >= stake) app.bet(match.id, fan.id, Math.random() < match.winChance ? 0 : 1, stake);
}

export function step(app: App, lobby: Lobby, real: (id: string) => boolean, gameMs: number) {
  const as = (id: string): Actor => ({ id, admin: false });
  const turn = turnOf(lobby);
  const captain = turn === null ? null : lobby.captains![turn];
  switch (lobby.status) {
    case 'open': {
      // Someone real is waiting: a pretend player gives up their spot.
      if (lobby.members.slice(LOBBY_SIZE).some(real)) {
        const leaving = lobby.members.slice(0, LOBBY_SIZE).findLast((id) => !real(id));
        if (leaving) app.act(lobby.id, as(leaving), { type: 'leave' });
        return;
      }
      const free = FRIENDS.filter((f) => !real(f.id) && !app.lobbyOf(f.id));
      if (lobby.members.length < LOBBY_SIZE && free.length > 0) app.act(lobby.id, as(free[Math.floor(Math.random() * free.length)]!.id), { type: 'join' });
      return;
    }
    case 'voting': {
      const voter = lobby.members.slice(0, LOBBY_SIZE).find((id) => !real(id) && lobby.votes[id] === undefined);
      if (voter) app.act(lobby.id, as(voter), { type: 'vote', option: Math.floor(Math.random() * lobby.options.length) });
      return;
    }
    case 'drafting': {
      if (real(captain!)) return;
      const best = undrafted(lobby).sort((a, b) => skill(b) - skill(a));
      app.act(lobby.id, as(captain!), { type: 'pick', playerId: best[Math.floor(Math.random() * Math.min(2, best.length))]! });
      return;
    }
    case 'veto': {
      if (real(captain!)) return;
      const maps = remainingMaps(lobby);
      app.act(lobby.id, as(captain!), { type: mapStep(lobby) === 'pick' ? 'pickMap' : 'ban', map: maps[Math.floor(Math.random() * maps.length)]! });
      return;
    }
    case 'side':
      if (!real(captain!)) app.act(lobby.id, as(captain!), { type: 'side', side: Math.random() < 0.5 ? 'attack' : 'defense' });
      return;
    case 'live': {
      if (lobby.report) {
        const reporter = lobby.teams[0].includes(lobby.report.by) ? 0 : 1;
        const other = lobby.teams[1 - reporter]!.find((id) => !real(id));
        if (other) app.act(lobby.id, as(other), { type: 'confirm' });
        return;
      }
      const match: MatchSummary | null = lobby.matchId ? app.store.match(lobby.matchId) : null;
      if (match && Date.now() - match.startedAt > gameMs) void app.checkMatches(match.id);
      else if (match) watch(app, match, real);
      return;
    }
  }
}
