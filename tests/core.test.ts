import { describe, expect, it } from 'vitest';
import { fairTeams, unfairness, WISH_ROOM, type BalancePlayer } from '../server/core/balance.ts';
import { rolesPlayed } from '../server/core/roles.ts';
import { ACS_PER_ELO, eloChanges, playPoints, ROLE_ACS, seedElo, winChance, type RatedLine } from '../server/core/elo.ts';
import {
  applyAction,
  applyTimeout,
  createLobby,
  draftTurn,
  finishMap,
  isValidScore,
  LobbyError,
  mapStep,
  mapSteps,
  mapTurn,
  remainingMaps,
  seriesScore,
  turnOf,
  undrafted,
  type Context,
} from '../server/core/lobby.ts';
import type { Lobby, LobbyAction, Role } from '../shared/types.ts';

const POOL = ['Abyss', 'Bind', 'Corrode', 'Haven', 'Lotus', 'Summit', 'Sunset'];
const elos: Record<string, number> = { p0: 1000, p1: 1400, p2: 1350, p3: 1200, p4: 1150, p5: 1100, p6: 1050, p7: 980, p8: 900, p9: 820 };
const ids = Object.keys(elos);
const player = (id: string): BalancePlayer => ({ id, elo: elos[id] ?? 1000, roles: [] });

const ctx = (actorId: string, over: Partial<Context> = {}): Context => ({
  actorId,
  isAdmin: false,
  now: 1_000,
  player,
  mapPool: POOL,
  lastMap: null,
  random: () => 0.4,
  ...over,
});
const act = (lobby: Lobby, who: string, action: LobbyAction, over?: Partial<Context>) => applyAction(lobby, action, ctx(who, over));

function full(settings: Parameters<typeof createLobby>[3] = {}): Lobby {
  let lobby = createLobby('l1', 'valorant', 'p0', settings, 0);
  for (const id of ids.slice(1)) lobby = act(lobby, id, { type: 'join' });
  return lobby;
}

describe('elo', () => {
  it('seeds from rank, using peak for unranked players', () => {
    expect(seedElo(0, 0)).toBe(1000);
    expect(seedElo(12, 12)).toBe(1060);
    expect(seedElo(12, 18)).toBeGreaterThan(seedElo(12, 12));
    expect(seedElo(0, 18)).toBeGreaterThan(1200);
  });

  const lines = (stats: boolean): RatedLine[] =>
    ids.map((id, i) => ({
      playerId: id,
      team: i < 5 ? 0 : 1,
      elo: 1000,
      gamesPlayed: 20,
      role: null,
      acs: stats ? 150 + i * 15 : null,
    }));

  it('is plain win/loss without a scoreboard', () => {
    const changes = eloChanges(lines(false), 0);
    expect(changes.get('p0')).toBe(12);
    expect(changes.get('p9')).toBe(-12);
    expect(eloChanges(lines(false).map((l) => ({ ...l, gamesPlayed: 7 })), 0).get('p0')).toBe(18);
    // Also when only one player's numbers are missing, because there's nothing fair to compare with.
    const partly = lines(true).map((l) => (l.playerId === 'p2' ? { ...l, acs: null } : l));
    expect(ids.slice(0, 5).map((id) => eloChanges(partly, 0).get(id))).toEqual([12, 12, 12, 12, 12]);
  });

  it('adds up to 12 for playing better than expected, and a win always gains', () => {
    const changes = eloChanges(lines(true), 0);
    const winners = ids.slice(0, 5).map((id) => changes.get(id)!);
    const losers = ids.slice(5).map((id) => changes.get(id)!);
    expect(winners).toEqual([...winners].sort((x, y) => x - y));
    expect(losers).toEqual([...losers].sort((x, y) => x - y));
    // Playing well moves Elo between teammates. It doesn't make more of it.
    expect(Math.abs(winners.reduce((x, y) => x + y, 0) - 60)).toBeLessThanOrEqual(3);
    const wild = lines(true).map((l, i) => ({ ...l, acs: i % 5 === 0 ? 20 : i % 5 === 4 ? 500 : 200 }));
    for (const change of eloChanges(wild, 0).values()) expect(Math.abs(change)).toBeLessThanOrEqual(24);
    expect(eloChanges(wild, 0).get('p0')).toBe(1);
    expect(eloChanges(wild, 1).get('p4')).toBe(-1);
  });

  it('expects more from a higher Elo, and less from an initiator than from a duelist', () => {
    const level = lines(true).map((l) => ({ ...l, acs: 200 }));
    const points = (change: Partial<RatedLine>) => playPoints(level.map((l) => (l.playerId === 'p0' ? { ...l, ...change } : l))).get('p0')!;
    expect(points({})).toBeCloseTo(0);
    expect(points({ elo: 1200 })).toBeLessThan(-3);
    expect(points({ elo: 1200, acs: 200 + 200 * ACS_PER_ELO })).toBeCloseTo(0);
    expect(points({ role: 'Initiator' })).toBeGreaterThan(2);
    expect(points({ role: 'Initiator' })).toBeGreaterThan(points({ role: 'Duelist' }) + 3);
    expect(points({ role: 'Duelist', acs: 200 + ROLE_ACS.Duelist })).toBeCloseTo(0);
  });

  it("settles instead of letting the top scorer climb forever", () => {
    // Two equal teams that take turns winning. p4 always scores what a player 150 above the rest would.
    const elo = new Map(ids.map((id) => [id, 1200]));
    for (let game = 0; game < 400; game++) {
      const rated = ids.map((id, i): RatedLine => ({ playerId: id, team: i < 5 ? 0 : 1, elo: elo.get(id)!, gamesPlayed: 20, role: null, acs: 200 + (id === 'p4' ? 150 * ACS_PER_ELO : 0) }));
      for (const [id, change] of eloChanges(rated, game % 2 === 0 ? 0 : 1)) elo.set(id, elo.get(id)! + change);
      if (game === 199) expect(elo.get('p4')! - elo.get('p0')!).toBeGreaterThan(110);
    }
    expect(elo.get('p4')! - elo.get('p0')!).toBeLessThan(170);
  });

  it('gives the underdog more for a win', () => {
    const uneven = lines(false).map((l) => ({ ...l, elo: l.team === 0 ? 1200 : 1000 }));
    expect(eloChanges(uneven, 1).get('p9')!).toBeGreaterThan(eloChanges(uneven, 0).get('p0')!);
  });
});

describe('balancing', () => {
  it('finds a near-even split and offers different options', () => {
    const options = fairTeams(ids.map(player));
    expect(options).toHaveLength(3);
    expect(Math.abs(options[0]!.winChance - 0.5)).toBeLessThan(0.03);
    for (const option of options) {
      expect(new Set(option.teams.flat()).size).toBe(10);
      expect(option.teams[0]).toHaveLength(5);
    }
    expect(new Set(options.map((o) => [...o.teams[0]].sort().join())).size).toBe(3);
  });

  it('counts a role from a quarter of the games, most played first', () => {
    const roleOf = new Map<string, Role>([['jett', 'Duelist'], ['raze', 'Duelist'], ['sova', 'Initiator'], ['omen', 'Controller'], ['sage', 'Sentinel']]);
    const play = (games: Record<string, number>) => rolesPlayed(Object.entries(games).map(([agent, n]) => ({ agent, games: n })), roleOf);
    expect(play({ sova: 25, jett: 30, raze: 21, omen: 24 })).toEqual(['Duelist', 'Initiator']);
    expect(play({ jett: 5, sova: 5, omen: 5, sage: 5 })).toHaveLength(4);
    // An agent the site doesn't know yet doesn't count against the others.
    expect(play({ brandnew: 90, sage: 10 })).toEqual(['Sentinel']);
    expect(play({})).toEqual([]);
  });

  it('spreads scarce roles across the teams', () => {
    const roles = ids.map((id, i) => ({ id, elo: 1000, roles: [i < 2 ? ('Controller' as const) : ('Duelist' as const)] }));
    const best = fairTeams(roles)[0]!;
    expect(best.teams[0].filter((id) => id === 'p0' || id === 'p1')).toHaveLength(1);
  });

  it('follows prefer and avoid picks only while teams stay about as fair', () => {
    const elos = [1500, 1420, 1360, 1300, 1240, 1200, 1150, 1080, 1010, 940];
    const plain = elos.map((elo, i): BalancePlayer => ({ id: `p${i}`, elo, roles: [] }));
    const cost = (teams: [string[], string[]]) => unfairness(...(teams.map((team) => team.map((id) => plain.find((p) => p.id === id)!)) as [BalancePlayer[], BalancePlayer[]]));
    const fairest = cost(fairTeams(plain)[0]!.teams);

    const wishing = plain.map((p) => (p.id === 'p3' ? { ...p, prefer: 'p6', avoid: 'p4' } : p));
    const [option] = fairTeams(wishing);
    expect(option!.wishes).toEqual({ met: 2, total: 2 });
    expect(cost(option!.teams)).toBeLessThanOrEqual(fairest + WISH_ROOM);

    // The five best all want each other. That would be a stomp, so it doesn't happen.
    const greedy = plain.map((p, i) => ({ ...p, prefer: i < 5 ? `p${(i + 1) % 5}` : null }));
    expect(cost(fairTeams(greedy)[0]!.teams)).toBeLessThanOrEqual(fairest + WISH_ROOM);
    // Picks about people who aren't playing don't count.
    expect(fairTeams(plain.map((p) => ({ ...p, prefer: 'away' })))[0]!.wishes.total).toBe(0);
  });

  it('calls an even game even', () => expect(winChance(1100, 1100)).toBe(0.5));
});

describe('lobby', () => {
  it('drafts in snake order and bans from the second team', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(draftTurn)).toEqual([0, 1, 1, 0, 0, 1, 1, 0]);
    expect([0, 1, 2, 3, 4, 5].map(mapTurn)).toEqual([1, 0, 1, 0, 1, 0]);
  });

  it('runs a captains draft, veto and score from start to finish', () => {
    let lobby = act(full(), 'p0', { type: 'start' });
    expect(lobby.status).toBe('drafting');
    expect(lobby.captains).toEqual(['p2', 'p1']); // lower-rated captain picks first
    expect(() => act(lobby, 'p1', { type: 'pick', playerId: 'p3' })).toThrow("other captain's turn");
    expect(() => act(lobby, 'p5', { type: 'pick', playerId: 'p3' })).toThrow('Only captains');

    while (lobby.status === 'drafting') {
      lobby = act(lobby, lobby.captains![turnOf(lobby)!], { type: 'pick', playerId: undrafted(lobby)[0]! });
    }
    expect(lobby.teams.map((t) => t.length)).toEqual([5, 5]);
    expect(lobby.picks).toHaveLength(8);
    expect(lobby.status).toBe('veto');

    for (const map of POOL.slice(0, 6)) lobby = act(lobby, lobby.captains![turnOf(lobby)!], { type: 'ban', map });
    expect(lobby).toMatchObject({ status: 'side', map: 'Sunset' });
    lobby = act(lobby, 'p1', { type: 'side', side: 'defense' });
    expect(lobby).toMatchObject({ status: 'live', startSide: 'attack', deadline: null });

    expect(() => act(lobby, 'p2', { type: 'report', score: [13, 12] })).toThrow(LobbyError);
    lobby = act(lobby, 'p2', { type: 'report', score: [13, 9] });
    const teammate = lobby.teams[0].find((id) => id !== 'p2')!;
    expect(() => act(lobby, teammate, { type: 'confirm' })).toThrow('other team');
    expect(act(lobby, 'p1', { type: 'confirm' }).status).toBe('finished');
  });

  it('auto-picks, auto-bans and auto-sides when captains run out of time', () => {
    let lobby = act(full(), 'p0', { type: 'start' });
    let now = 1_000;
    let steps = 0;
    while (lobby.deadline !== null && steps++ < 40) {
      expect(applyTimeout(lobby, ctx('', { now: lobby.deadline - 1 }))).toBe(lobby);
      now = lobby.deadline;
      lobby = applyTimeout(lobby, ctx('', { now }));
    }
    expect(lobby.status).toBe('live');
    expect(lobby.picks[0]).toEqual({ playerId: 'p3', team: 0, auto: true });
    expect(new Set(lobby.teams.flat()).size).toBe(10);
  });

  it('locks the winning vote once all ten have voted', () => {
    let lobby = act(full({ mode: 'balanced', mapMethod: 'random' }), 'p0', { type: 'start' });
    expect(lobby.status).toBe('voting');
    const wanted = lobby.options[1]!;
    ids.forEach((id, i) => (lobby = act(lobby, id, { type: 'vote', option: i < 6 ? 1 : 0 })));
    expect(lobby.teams).toEqual(wanted.teams);
    expect(lobby.status).toBe('live');
    expect(POOL).toContain(lobby.map);
  });

  it('avoids repeating the last map', () => {
    for (let i = 0; i < 20; i++) {
      const start = full({ mode: 'balanced', mapMethod: 'random' });
      const lobby = act(act(start, 'p0', { type: 'start' }), 'p0', { type: 'lock' }, { lastMap: 'Haven', random: () => i / 20 });
      expect(lobby.map).not.toBe('Haven');
    }
  });

  it('keeps an eleventh player as a sub', () => {
    const lobby = act(act(full(), 'extra', { type: 'join' }), 'p0', { type: 'start' });
    expect([...lobby.teams.flat(), ...undrafted(lobby)]).not.toContain('extra');
    expect(act(lobby, 'extra', { type: 'leave' }).members).toHaveLength(10);
  });

  it('uses volunteers as captains, and the closest rating when only one volunteers', () => {
    let lobby = full({ captainMethod: 'volunteer' });
    lobby = act(lobby, 'p5', { type: 'volunteer', on: true });
    expect(act(lobby, 'p0', { type: 'start' }).captains).toEqual(expect.arrayContaining(['p5']));
    lobby = act(lobby, 'p9', { type: 'volunteer', on: true });
    expect(act(lobby, 'p0', { type: 'start' }).captains).toEqual(['p9', 'p5']);
  });

  it('hands the lobby on when the host leaves, and protects host actions', () => {
    const lobby = act(full(), 'p0', { type: 'leave' });
    expect(lobby.hostId).toBe('p1');
    expect(() => act(lobby, 'p2', { type: 'kick', playerId: 'p3' })).toThrow('Only the host');
    expect(() => act(lobby, 'p1', { type: 'start' })).toThrow('1 to go');
    expect(act(lobby, 'p2', { type: 'kick', playerId: 'p3' }, { isAdmin: true }).members).not.toContain('p3');
  });

  it('knows a finished score', () => {
    for (const s of [[13, 0], [11, 13], [14, 12], [13, 14], [18, 16]] as [number, number][]) expect(isValidScore(s)).toBe(true);
    for (const s of [[12, 10], [13, 12], [13, 13], [15, 12], [14, 9], [13.5, 2], [-1, 13]] as [number, number][]) expect(isValidScore(s)).toBe(false);
  });

  it('clamps bad settings instead of trusting them', () => {
    const lobby = act(full(), 'p0', { type: 'settings', settings: { turnSeconds: 9999, mode: 'nonsense' as never } });
    expect(lobby.settings).toMatchObject({ turnSeconds: 120, mode: 'captains' });
  });
});

describe('a series', () => {
  /** Drafts, then bans and picks the first map left. Returns the lobby plus who did what. */
  function toLive(bestOf: 1 | 3 | 5, over?: Partial<Context>) {
    let lobby = act(full({ bestOf }), 'p0', { type: 'start' }, over);
    while (lobby.status === 'drafting') lobby = act(lobby, lobby.captains![turnOf(lobby)!], { type: 'pick', playerId: undrafted(lobby)[0]! }, over);
    const log: string[] = [];
    while (lobby.status !== 'live') {
      const turn = turnOf(lobby)!;
      const who = lobby.captains![turn];
      if (lobby.status === 'side') {
        log.push(`${turn} side ${lobby.map}`);
        lobby = act(lobby, who, { type: 'side', side: 'attack' }, over);
      } else {
        const type = mapStep(lobby) === 'pick' ? 'pickMap' : 'ban';
        const map = remainingMaps(lobby)[0]!;
        log.push(`${turn} ${type} ${map}`);
        lobby = act(lobby, who, { type, map }, over);
      }
    }
    return { lobby, log };
  }

  it('leaves exactly enough maps, whatever the size of the pool', () => {
    expect(mapSteps(7, 1).join()).toBe('ban,ban,ban,ban,ban,ban');
    expect(mapSteps(7, 3).join()).toBe('ban,ban,pick,pick,ban,ban');
    expect(mapSteps(7, 5).join()).toBe('ban,ban,pick,pick,pick,pick');
    for (const bestOf of [1, 3, 5] as const) {
      for (let pool = bestOf; pool <= 12; pool++) {
        const steps = mapSteps(pool, bestOf);
        expect(steps).toHaveLength(pool - 1);
        expect(steps.filter((step) => step === 'pick')).toHaveLength(bestOf - 1);
      }
    }
  });

  it('bans, picks and chooses sides in the right order for a best of 3', () => {
    const { lobby, log } = toLive(3);
    expect(log).toEqual([
      '1 ban Abyss', '0 ban Bind',
      '1 pickMap Corrode', '0 side Corrode',
      '0 pickMap Haven', '1 side Haven',
      '1 ban Lotus', '0 ban Summit',
      '1 side Sunset',
    ]);
    // Sides are stored for team 0: it attacks where it chose, and defends where team 1 did.
    expect(lobby.maps.map((m) => [m.map, m.pickedBy, m.startSide])).toEqual([['Corrode', 1, 'attack'], ['Haven', 0, 'defense'], ['Sunset', null, 'defense']]);
    expect(lobby).toMatchObject({ status: 'live', map: 'Corrode', startSide: 'attack', deadline: null });
  });

  it('takes turns picking four maps for a best of 5', () => {
    const { lobby, log } = toLive(5);
    expect(log.filter((line) => line.includes('pickMap'))).toEqual(['1 pickMap Corrode', '0 pickMap Haven', '1 pickMap Lotus', '0 pickMap Summit']);
    expect(new Set(lobby.maps.map((m) => m.map)).size).toBe(5);
  });

  it('works with a pool that has no maps to spare, and refuses one that is too small', () => {
    expect(toLive(3, { mapPool: POOL.slice(0, 3) }).lobby.maps).toHaveLength(3);
    expect(toLive(3, { mapPool: POOL.slice(0, 4) }).lobby.maps).toHaveLength(3);
    expect(() => toLive(5, { mapPool: POOL.slice(0, 4) })).toThrow('needs 5 maps');
  });

  it('refuses a ban when it is time to pick', () => {
    let lobby = act(full({ bestOf: 3 }), 'p0', { type: 'start' });
    while (lobby.status === 'drafting') lobby = act(lobby, lobby.captains![turnOf(lobby)!], { type: 'pick', playerId: undrafted(lobby)[0]! });
    expect(() => act(lobby, 'p1', { type: 'pickMap', map: 'Abyss' })).toThrow('banning a map now');
    lobby = act(act(lobby, 'p1', { type: 'ban', map: 'Abyss' }), 'p2', { type: 'ban', map: 'Bind' });
    expect(() => act(lobby, 'p1', { type: 'ban', map: 'Haven' })).toThrow('picking a map now');
    expect(() => act(lobby, 'p1', { type: 'pickMap', map: 'Abyss' })).toThrow('already taken');
  });

  it('ends as soon as one team has won enough maps', () => {
    let { lobby } = toLive(3);
    lobby = finishMap(lobby, [13, 4]);
    expect(lobby).toMatchObject({ status: 'live', map: 'Haven', startSide: 'defense', matchId: null });
    expect(finishMap(lobby, [13, 11]).status).toBe('finished');
    lobby = finishMap(lobby, [11, 13]);
    expect(lobby).toMatchObject({ status: 'live', map: 'Sunset' });
    lobby = finishMap(lobby, [12, 14]);
    expect(lobby.status).toBe('finished');
    expect(seriesScore(lobby.maps)).toEqual([1, 2]);

    lobby = toLive(5).lobby;
    for (const score of [[13, 1], [1, 13], [13, 2]] as [number, number][]) lobby = finishMap(lobby, score);
    expect(lobby.status).toBe('live');
    expect(finishMap(lobby, [13, 3]).status).toBe('finished');
  });

  it("doesn't take a score for a map that's already done", () => {
    const lobby = { ...finishMap(toLive(3).lobby, [13, 4]), matchId: 8 };
    expect(() => act(lobby, 'p1', { type: 'report', score: [13, 4], matchId: 7 })).toThrow('already has its result');
    expect(act(lobby, 'p1', { type: 'report', score: [13, 4], matchId: 8 }).report).not.toBeNull();
  });

  it('plays different random maps, taking turns on attack', () => {
    for (let i = 0; i < 20; i++) {
      const start = act(full({ mode: 'balanced', mapMethod: 'random', bestOf: 5 }), 'p0', { type: 'start' });
      const { maps } = act(start, 'p0', { type: 'lock' }, { lastMap: 'Haven', random: () => i / 20 });
      expect(new Set(maps.map((m) => m.map)).size).toBe(5);
      expect(maps.map((m) => m.map)).not.toContain('Haven');
      expect(maps[0]!.startSide).not.toBe(maps[1]!.startSide);
    }
  });

  it('gets to the game by itself when both captains are away', () => {
    let lobby = act(full({ bestOf: 5 }), 'p0', { type: 'start' });
    for (let steps = 0; lobby.deadline !== null && steps < 60; steps++) lobby = applyTimeout(lobby, ctx('', { now: lobby.deadline }));
    expect(lobby.status).toBe('live');
    expect(lobby.maps).toHaveLength(5);
  });
});
