// Who killed whom, clutches and aces: counting them, keeping them, and looking up older games.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, whoPlayed } from '../server/app.ts';
import { fightsOf, type Fights, type Kill } from '../server/core/fights.ts';
import { awards } from '../server/core/recap.ts';
import { remainingMaps, turnOf, undrafted } from '../server/core/lobby.ts';
import { Store } from '../server/db.ts';
import { versusMessage } from '../server/discord/panel.ts';
import { GameContent } from '../server/stats/content.ts';
import { noStats, type ExternalMatch, type StatsProvider } from '../server/stats/provider.ts';

const RED = ['r1', 'r2', 'r3', 'r4', 'r5'];
const BLUE = ['b1', 'b2', 'b3', 'b4', 'b5'];
const sides = new Map([...RED.map((id) => [id, 'Red'] as const), ...BLUE.map((id) => [id, 'Blue'] as const)]);
/** "r1>b1 b2>r1" is one round, in order. */
const round = (n: number, text: string): Kill[] => text.split(' ').map((kill, i) => ({ round: n, at: i * 1000, killer: kill.split('>')[0]!, victim: kill.split('>')[1]! }));
const one = (text: string, winner = 'Red') => fightsOf(sides, round(0, text), new Map([[0, winner]]));

describe('counting a round', () => {
  it('adds up kills on each other, in any order, over all rounds', () => {
    const kills = [...round(0, 'r1>b1 b2>r1'), ...round(1, 'r1>b1 r1>b2')].reverse();
    expect(fightsOf(sides, kills, new Map()).duels).toEqual(
      expect.arrayContaining([{ killer: 'r1', victim: 'b1', kills: 2 }, { killer: 'r1', victim: 'b2', kills: 1 }, { killer: 'b2', victim: 'r1', kills: 1 }]),
    );
  });

  it('leaves out teammates, the spike and people who only watched', () => {
    expect(one('r1>r2 r1>r1 ghost>b1 r1>ghost').duels).toEqual([]);
  });

  it('knows a clutch by how many were left when they were alone', () => {
    expect(one('b1>r1 b1>r2 r5>b1 b2>r3 b2>r4 r5>b2 r5>b3 r5>b4 r5>b5').clutches).toEqual([{ player: 'r5', against: 4 }]);
    expect(one('b1>r1 b1>r2 b1>r3 b1>r4 r5>b1', 'Red').clutches).toEqual([{ player: 'r5', against: 5 }]);
  });

  it('needs the round to be won, and someone left to beat', () => {
    const lost = 'b1>r1 b1>r2 b1>r3 b1>r4 r5>b1 b2>r5';
    expect(one(lost, 'Blue').clutches).toEqual([]);
    // The spike went off after they died, so they still won it.
    expect(one(lost, 'Red').clutches).toEqual([{ player: 'r5', against: 5 }]);
    expect(one('r1>b1 r1>b2 r1>b3 r1>b4 b5>r1 b5>r2 b5>r3 r4>b5').clutches).toEqual([]);
    expect(fightsOf(sides, round(0, lost), new Map()).clutches).toEqual([]);
  });

  it("doesn't call it a clutch when a teammate came back to life", () => {
    expect(one('b1>r1 b1>r2 b1>r3 b1>r4 r4>b1 r5>b2 r5>b3 r5>b4 r5>b5').clutches).toEqual([]);
    expect(one('b1>r1 b1>r2 b1>r3 b1>r4 b1>r4 r5>b1 r5>b2 r5>b3 r5>b4 r5>b5').clutches).toEqual([]);
  });

  it('gives an ace for all five, not for killing someone twice', () => {
    expect(one('r1>b1 r1>b2 r1>b3 r1>b4 r1>b5').aces).toEqual(['r1']);
    expect(one('r1>b1 r1>b1 r1>b2 r1>b3 r1>b4 r2>b5').aces).toEqual([]);
  });
});

const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
let store: Store;
let app: App;
let history: ExternalMatch[];
let asked: string[];
let lookup: (id: string) => ExternalMatch | null;

beforeEach(() => {
  store = new Store(':memory:');
  history = [];
  asked = [];
  lookup = (id) => history.find((match) => match.id === id) ?? null;
  const stats: StatsProvider = {
    ...noStats, enabled: true, customGames: async () => history,
    match: async (id) => (asked.push(id), lookup(id)),
  };
  app = new App(store, stats, new GameContent(store, stats));
  for (const id of [...ids, 'extra']) app.seen({ id, name: id.toUpperCase(), avatar: null });
  for (const id of [...ids, 'extra']) {
    store.saveAccount('valorant', { playerId: id, puuid: `u-${id}`, handle: `${id}#x`, region: 'eu', tier: 15, tierName: '', rr: 0, peakTier: 15, peakTierName: '', updatedAt: 1 });
  }
});

/** A game between drafted teams, as Valorant reports it. */
function playedGame(fights: (teams: [string[], string[]]) => Fights, instead: string | null = null) {
  let lobby = app.create('p0', { mapMethod: 'random' });
  const act = (who: string, action: Parameters<App['act']>[2]) => (lobby = app.act(lobby.id, { id: who, admin: false }, action));
  for (const id of ids.slice(1)) act(id, { type: 'join' });
  act('p0', { type: 'start' });
  while (lobby.status === 'drafting') act(lobby.captains![turnOf(lobby)!], { type: 'pick', playerId: undrafted(lobby)[0]! });
  expect(remainingMaps(lobby)).toBeDefined();
  const teams = lobby.teams as [string[], string[]];
  // Somebody else played in the first captain's spot.
  const as = (id: string) => (instead && id === teams[0][0] ? instead : id);
  const puuid = (id: string) => `u-${as(id)}`;
  const made = fights(teams);
  history = [{
    id: `ext-${lobby.matchId}`, map: null, startedAt: Date.now(), endedAt: Date.now(), score: { Red: 7, Blue: 13 },
    players: teams.flatMap((team, t) => team.map((id, i) => ({
      puuid: puuid(id), handle: `${as(id)}#x`, side: t === 0 ? ('Blue' as const) : ('Red' as const), agent: `agent-${i}`,
      kills: 20 - i + t, deaths: 14, assists: 3, acs: 260 - i * 20 - t, adr: 150, hs: 0.2, firstKills: 1,
    }))),
    fights: {
      duels: made.duels.map((duel) => ({ ...duel, killer: puuid(duel.killer), victim: puuid(duel.victim) })),
      clutches: made.clutches.map((clutch) => ({ ...clutch, player: puuid(clutch.player) })),
      aces: made.aces.map(puuid),
    },
  }];
  return { id: lobby.matchId!, teams };
}
const rivals = ([a, b]: [string[], string[]]): Fights => ({
  duels: [{ killer: a[0]!, victim: b[0]!, kills: 7 }, { killer: b[0]!, victim: a[0]!, kills: 2 }],
  clutches: [{ player: a[1]!, against: 1 }, { player: a[1]!, against: 3 }],
  aces: [b[2]!],
});
const line = (matchId: number, id: string) => store.match(matchId)!.lines.find((l) => l.playerId === id)!;

describe('a finished game', () => {
  it('keeps who killed whom, for the match, Compare and the recap', async () => {
    const { id, teams: [a, b] } = playedGame(rivals);
    expect(await app.checkMatches(id)).toBe(true);
    expect(store.match(id)!.status).toBe('done');
    expect(store.duels([id])).toEqual(expect.arrayContaining([{ killer: a[0], victim: b[0], kills: 7 }, { killer: b[0], victim: a[0], kills: 2 }]));
    expect(line(id, a[1]!)).toMatchObject({ clutches: [3, 1], aces: 0 });
    expect(line(id, b[2]!)).toMatchObject({ clutches: [], aces: 1 });

    const versus = app.versus(b[0]!, a[0]!)!;
    expect(versus.against.map((side) => side.kills)).toEqual([2, 7]);
    expect(app.versus(a[1]!, b[2]!)!.against).toMatchObject([{ kills: 0, clutches: 2 }, { kills: 0, clutches: 0 }]);
    expect(JSON.stringify(versusMessage(versus, 'https://x'))).toContain(`Killed ${a[0]!.toUpperCase()} 2×`);

    const night = app.night(id)!.awards;
    expect(night.find((award) => award.kind === 'nemesis')).toMatchObject({ playerId: a[0], rivalId: b[0], title: `${b[0]!.toUpperCase()}'s nemesis`, value: `7 kills on ${b[0]!.toUpperCase()}`, note: '2 the other way' });
    expect(night.find((award) => award.kind === 'clutch')).toMatchObject({ playerId: a[1], matchId: id, note: '2 clutches in all' });
    expect(night.find((award) => award.kind === 'ace')).toMatchObject({ playerId: b[2], title: 'Ace' });
  });

  it('forgets a voided game, and follows a corrected player', async () => {
    const { id, teams: [a, b] } = playedGame(rivals);
    await app.checkMatches(id);
    app.fixPlayer(id, a[0]!, 'extra');
    expect(app.versus('extra', b[0]!)!.against.map((side) => side.kills)).toEqual([7, 2]);
    expect(app.versus(a[0]!, b[0]!)!.against.map((side) => side.kills)).toEqual([null, null]);
    app.setVoid(id, true);
    expect(app.versus('extra', b[0]!)!.against[0].kills).toBeNull();
  });

  it('counts them for the stand-in, or for the spot of an account nobody linked', async () => {
    const standIn = playedGame(rivals, 'extra');
    await app.checkMatches(standIn.id);
    const killers = (id: number) => store.duels([id]).map((duel) => duel.killer);
    expect(killers(standIn.id)).toContain('extra');
    expect(killers(standIn.id)).not.toContain(standIn.teams[0][0]);

    const stranger = playedGame(rivals, 'nobody');
    await app.checkMatches(stranger.id);
    expect(killers(stranger.id)).toContain(stranger.teams[0][0]);
  });
});

describe('older games', () => {
  /** A game from before kills were kept. */
  const older = async () => {
    const game = playedGame(rivals);
    const { fights } = history[0]!;
    store.attachScoreboard(game.id, history[0]!, new Map(game.teams.flat().map((id) => [id, history[0]!.players.find((p) => p.puuid === `u-${id}`)!])));
    store.finishMatch(game.id, [13, 7], Date.now());
    app.act(app.activeLobbies()[0]!.id, { id: 'p0', admin: true }, { type: 'cancel' });
    expect(fights.duels).toHaveLength(2);
    return game;
  };

  it('get their kills later, once, without touching anyone\'s Elo', async () => {
    const { id, teams: [a, b] } = await older();
    expect(app.versus(a[0]!, b[0]!)!.against[0].kills).toBeNull();
    const before = store.match(id)!.lines.map((l) => [l.playerId, l.eloDelta]);
    await app.fillFights();
    expect(store.duels([id])).toHaveLength(2);
    expect(line(id, a[1]!).clutches).toEqual([3, 1]);
    expect(line(id, a[4]!).clutches).toEqual([]);
    expect(store.match(id)!.lines.map((l) => [l.playerId, l.eloDelta])).toEqual(before);
    await app.fillFights();
    expect(asked).toEqual([`ext-${id}`]);
  });

  it('are left alone when the game is gone, and tried again when the service was down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { id } = await older();
    const found = lookup;
    lookup = () => { throw new Error('503'); };
    await app.fillFights();
    lookup = found;
    await app.fillFights();
    expect(asked).toHaveLength(1);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await app.fillFights();
    expect(store.duels([id])).toHaveLength(2);

    const gone = await older();
    lookup = () => null;
    await app.fillFights();
    await app.fillFights();
    expect(asked.filter((match) => match === `ext-${gone.id}`)).toHaveLength(1);
    expect(line(gone.id, 'p0').clutches).toBeNull();
    warn.mockRestore();
    vi.useRealTimers();
  });

  it("never guesses when two scoreboard lines are the same", async () => {
    const { id, teams: [a] } = await older();
    const twin = { ...history[0]!, players: history[0]!.players.map((p, i) => (i === 1 ? { ...history[0]!.players[0]!, puuid: p.puuid } : p)) };
    const who = whoPlayed(store.match(id)!, twin);
    expect([...who.values()]).not.toContain(a[0]);
    expect(who.size).toBe(8);
  });
});

it('only calls someone a nemesis when it is one-sided, and a clutch from two up', async () => {
  const { id, teams: [a, b] } = playedGame(rivals);
  await app.checkMatches(id);
  const match = store.match(id)!;
  const kinds = (x: number, y: number) => awards([match], 'night', [{ killer: a[0]!, victim: b[0]!, kills: x }, { killer: b[0]!, victim: a[0]!, kills: y }]).map((award) => award.kind);
  expect(kinds(4, 0)).not.toContain('nemesis');
  expect(kinds(9, 7)).not.toContain('nemesis');
  expect(kinds(5, 2)).toContain('nemesis');
  const small = { ...match, lines: match.lines.map((l) => ({ ...l, clutches: [1], aces: 0 })) };
  expect(awards([small], 'night').map((award) => award.kind)).not.toContain('clutch');
  expect(awards([small], 'night').map((award) => award.kind)).not.toContain('ace');
});
