// What can happen around a game: people leaving, forgotten lobbies, predictions, recaps and backups.

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Lobby, LobbyAction, LobbySettings, MatchLine, MatchSummary, PlayerCard } from '../shared/types.ts';
import { App, lineUp } from '../server/app.ts';
import { Backups } from '../server/backup.ts';
import { BETTING_MS, predictors, type StoredBet } from '../server/core/bets.ts';
import { mapStep, remainingMaps, standIns, turnOf, undrafted } from '../server/core/lobby.ts';
import { awards, mvpOf, nights } from '../server/core/recap.ts';
import { Store } from '../server/db.ts';
import { GameContent } from '../server/stats/content.ts';
import { noStats, type ExternalMatch, type StatsProvider } from '../server/stats/provider.ts';

const HOUR = 60 * 60_000;
const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
let store: Store;
let app: App;
let history: ExternalMatch[];

const link = (id: string) =>
  store.saveAccount('valorant', { playerId: id, puuid: `u-${id}`, handle: `${id}#x`, region: 'na', tier: 15, tierName: '', rr: 0, peakTier: 15, peakTierName: '', updatedAt: 1 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 31, 20) });
  store = new Store(':memory:');
  history = [];
  const stats: StatsProvider = { ...noStats, enabled: true, customGames: async () => history };
  app = new App(store, stats, new GameContent(store, stats));
  for (const id of [...ids, 'extra', 'fan']) app.seen({ id, name: `Player ${id}`, avatar: null });
});
afterEach(() => void vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const host = { id: 'p0', admin: false };

function open(settings: Partial<LobbySettings> = {}): Lobby {
  const lobby = app.create('p0', settings);
  for (const id of ids.slice(1)) app.act(lobby.id, { id, admin: false }, { type: 'join' });
  return app.lobby(lobby.id);
}

/** Plays a started lobby forward until it's at this stage. */
function until(stage: Lobby['status'], settings: Partial<LobbySettings> = {}): Lobby {
  let lobby = open(settings);
  lobby = app.act(lobby.id, host, { type: 'start' });
  while (lobby.status !== stage) {
    const turn = turnOf(lobby);
    const who = turn === null ? host : { id: lobby.captains![turn], admin: false };
    const action: LobbyAction =
      lobby.status === 'voting' ? { type: 'lock' }
      : lobby.status === 'drafting' ? { type: 'pick', playerId: undrafted(lobby)[0]! }
      : lobby.status === 'veto' ? { type: mapStep(lobby) === 'pick' ? 'pickMap' : 'ban', map: remainingMaps(lobby)[0]! }
      : { type: 'side', side: 'attack' };
    lobby = app.act(lobby.id, who, action);
  }
  return lobby;
}

function finish(lobby: Lobby, score: [number, number] = [13, 5]) {
  app.act(lobby.id, { id: lobby.captains![0], admin: false }, { type: 'report', score });
  app.act(lobby.id, { id: lobby.captains![1], admin: false }, { type: 'confirm' });
}

/** The game these teams played, as Valorant reports it. `as` is who sat in for whom. */
const game = (teams: [string[], string[]], as: Record<string, string> = {}): ExternalMatch => ({
  id: `ext-${Math.random()}`, map: null, startedAt: Date.now(), endedAt: Date.now() + HOUR / 2, score: { Red: 7, Blue: 13 },
  players: teams.flatMap((team, t) =>
    team.map((id, i) => ({
      puuid: `u-${as[id] ?? id}`, handle: `${as[id] ?? id}#x`, side: t === 0 ? ('Blue' as const) : ('Red' as const), agent: 'a',
      kills: as[id] ? 40 : 20 - i, deaths: 14, assists: 3, acs: as[id] ? 400 : 260 - i * 20 - t, adr: 150, hs: 0.2, firstKills: 1,
    })),
  ),
  fights: { duels: [], clutches: [], aces: [] },
});

describe('swapping a player', () => {
  for (const stage of ['drafting', 'veto', 'side', 'live'] as const) {
    it(`gives a stand-in the exact place, captain included (${stage})`, () => {
      const before = until(stage);
      const captain = before.captains![0];
      const after = app.act(before.id, host, { type: 'swap', out: captain, in: 'extra' });
      const swapped = (list: string[]) => list.map((id) => (id === captain ? 'extra' : id));
      expect(after.status).toBe(stage);
      expect(after.teams).toEqual(before.teams.map(swapped));
      expect(after.captains).toEqual(swapped([...before.captains!]));
      expect(after.members).toEqual(swapped(before.members));
      expect(after.hostId).not.toBe('extra');
      expect(app.lobbyOf(captain)).toBeNull();
      expect(JSON.stringify([after.teams, after.picks, after.captains])).not.toContain(`"${captain}"`);
    });
  }

  it('makes new splits when it happens during the vote', () => {
    const before = until('voting', { mode: 'balanced' });
    app.act(before.id, { id: 'p3', admin: false }, { type: 'vote', option: 0 });
    store.setSeed('extra', 'valorant', 1600);
    const after = app.act(before.id, host, { type: 'swap', out: 'p4', in: 'extra' });
    expect(after.votes).toEqual({});
    for (const option of after.options) expect(option.teams.flat().sort()).toEqual([...ids.filter((id) => id !== 'p4'), 'extra'].sort());
  });

  it('only lets the host do it, with someone who is free', () => {
    const lobby = until('drafting');
    const swap = (who: string, out: string, incoming: string) => () => app.act(lobby.id, { id: who, admin: false }, { type: 'swap', out, in: incoming });
    expect(swap('p5', 'p4', 'extra')).toThrow('Only the host');
    expect(swap('p0', 'p4', 'p6')).toThrow('already playing');
    expect(swap('p0', 'fan', 'extra')).toThrow('not one of the ten');
    expect(swap('p0', 'p4', 'nobody')).toThrow("doesn't exist");
    app.create('fan');
    expect(swap('p0', 'p4', 'fan')).toThrow('Player fan is in another lobby.');
    app.create('extra');
    expect(swap('p0', 'p4', 'extra')).toThrow('in another lobby');
  });

  it('moves a live game to whoever plays it, with the right odds', () => {
    store.setSeed('extra', 'valorant', 1800);
    const lobby = until('live');
    const out = lobby.teams[0][3]!;
    app.act(lobby.id, { id: out, admin: false }, { type: 'report', score: [13, 2] });
    app.bet(lobby.matchId!, 'extra', 0, 100);
    const after = app.act(lobby.id, host, { type: 'swap', out, in: 'extra' });
    expect(after.report).toBeNull(); // They can't report a game they're not in.
    const match = store.match(lobby.matchId!)!;
    expect(match.lines.map((l) => l.playerId).sort()).toEqual(after.teams.flat().sort());
    expect(match.winChance).toBeGreaterThan(0.6);
    expect(app.bets(match.id)).toEqual([]); // Nobody bets on their own game.
    finish(after);
    expect(app.players().find((p) => p.id === out)!.games).toBe(0);
    expect(app.players().find((p) => p.id === 'extra')!.games).toBe(1);
  });

  it('keeps finished maps with whoever played them', () => {
    const lobby = until('live', { bestOf: 3 });
    finish(lobby);
    const second = app.lobby(lobby.id);
    const out = second.teams[1][2]!;
    app.act(lobby.id, host, { type: 'swap', out, in: 'extra' });
    finish(app.lobby(lobby.id));
    const played = (id: number) => store.match(id)!.lines.map((l) => l.playerId);
    expect(played(1)).toContain(out);
    expect(played(2)).toContain('extra');
    expect(played(2)).not.toContain(out);
  });

  it('suggests subs first, then people in voice, then everyone else who plays', () => {
    const card = (id: string, inVoice: boolean, games = 1) => ({ id, inVoice, games, riot: null }) as unknown as PlayerCard;
    const lobby = { members: [...ids, 'sub'] };
    const cards = [card('p3', true), card('plays', false), card('talks', true, 0), card('never', false, 0), card('busy', true), card('sub', false, 0)];
    expect(standIns(lobby, cards, new Set(['busy'])).map((c) => c.id)).toEqual(['sub', 'talks', 'plays']);
  });
});

describe('someone else played in their place', () => {
  const all = [...ids, 'extra'];

  it('counts for the friend who really played, and keeps them for the next map', async () => {
    all.forEach(link);
    const lobby = until('live', { bestOf: 3 });
    const out = lobby.teams[1][4]!;
    history = [game(lobby.teams, { [out]: 'extra' })];
    expect(await app.checkMatches(lobby.matchId)).toBe(true);
    const match = store.match(lobby.matchId!)!;
    expect(match.lines.find((l) => l.playerId === 'extra')).toMatchObject({ kills: 40, playedAs: null, team: 1 });
    expect(match.lines.some((l) => l.playerId === out)).toBe(false);
    expect(app.players().find((p) => p.id === out)!.games).toBe(0);
    expect(app.lobby(lobby.id).teams[1][4]).toBe('extra');
    expect(store.match(app.lobby(lobby.id).matchId!)!.lines.some((l) => l.playerId === 'extra')).toBe(true);
  });

  it('says so when it was an account nobody has linked, and an admin can fix it', async () => {
    all.forEach(link);
    const lobby = until('live');
    const out = lobby.teams[0][1]!;
    history = [game(lobby.teams, { [out]: 'stranger' })];
    await app.checkMatches(lobby.matchId);
    const line = () => store.match(1)!.lines;
    expect(line().find((l) => l.playerId === out)).toMatchObject({ kills: 40, playedAs: 'stranger#x' });
    expect(line().filter((l) => l.playedAs).length).toBe(1);

    expect(() => app.fixPlayer(1, out, lobby.teams[1][0]!)).toThrow('already have a spot');
    expect(() => app.fixPlayer(1, 'fan', 'extra')).toThrow("weren't in this match");
    const total = app.players().reduce((sum, p) => sum + p.elo, 0);
    app.fixPlayer(1, out, 'fan');
    expect(line().find((l) => l.playerId === 'fan')).toMatchObject({ kills: 40, playedAs: null });
    expect(app.players().find((p) => p.id === out)).toMatchObject({ games: 0, elo: 1000 });
    expect(app.players().find((p) => p.id === 'fan')!.elo).toBeGreaterThan(1000);
    expect(app.players().reduce((sum, p) => sum + p.elo, 0)).toBe(total);
  });

  it('works when the score was typed in before the scoreboard turned up', async () => {
    all.forEach(link);
    const lobby = until('live');
    const out = lobby.teams[0][1]!;
    finish(lobby, [13, 7]);
    history = [game(lobby.teams, { [out]: 'extra' })];
    await app.checkMatches(1);
    expect(app.players().find((p) => p.id === out)!.games).toBe(0);
    expect(app.players().find((p) => p.id === 'extra')!.games).toBe(1);
  });

  it('never hands a linked stand-in to the wrong person when two spots changed', () => {
    all.forEach(link);
    const lobby = until('live');
    const [first, second] = [lobby.teams[0][1]!, lobby.teams[1][1]!];
    const puuids = new Map(all.map((id) => [id, `u-${id}`]));
    const result = lineUp(store.match(1)!, game(lobby.teams, { [first]: 'extra', [second]: 'stranger' }), puuids)!;
    expect(result.standIns).toEqual([{ out: first, in: 'extra' }]);
    expect([...result.playedAs]).toEqual([[second, 'stranger#x']]);
  });
});

describe('forgotten lobbies', () => {
  const tick = () => (app as unknown as { tick(): void }).tick();

  it('closes one nobody touched for hours, and frees everyone in it', () => {
    const lobby = app.create('p0');
    later(3 * HOUR);
    app.act(lobby.id, { id: 'p1', admin: false }, { type: 'join' });
    later(3 * HOUR);
    tick();
    expect(app.activeLobbies()).toHaveLength(1); // Someone joined three hours ago.
    const closed = vi.fn();
    app.on('lobby', closed);
    later(HOUR);
    tick();
    expect(closed.mock.calls[0]![0]).toMatchObject({ status: 'cancelled', quiet: true });
    expect(app.lobbyOf('p1')).toBeNull();
    expect(store.activeLobbies()).toEqual([]);
  });

  it('leaves a game alone for the night, then takes the score nobody argued with', () => {
    const lobby = until('live');
    app.act(lobby.id, { id: lobby.captains![1], admin: false }, { type: 'report', score: [9, 13] });
    later(11 * HOUR);
    tick();
    expect(app.activeLobbies()).toHaveLength(1);
    later(HOUR);
    tick();
    expect(app.activeLobbies()).toEqual([]);
    expect(store.match(1)).toMatchObject({ status: 'done', score: [9, 13] });
  });

  it('drops a game without any score', () => {
    until('live');
    later(12 * HOUR);
    tick();
    expect(app.activeLobbies()).toEqual([]);
    expect(store.match(1)).toBeNull();
  });
});

describe('asking for players', () => {
  it('tags free people who want it, and not over and over', () => {
    const lobby = app.create('p0');
    for (const id of ['p0', 'p1', 'fan']) app.setPings(id, true);
    app.act(lobby.id, { id: 'p1', admin: false }, { type: 'join' });
    expect(() => app.callPlayers(lobby.id, { id: 'p1', admin: false })).toThrow('Only the host');
    expect(app.callPlayers(lobby.id, host)).toMatchObject({ ids: ['fan'], missing: 8 });
    later(2 * 60_000);
    expect(() => app.callPlayers(lobby.id, host)).toThrow('again in 3 min');
    later(3 * 60_000);
    for (const id of ids.slice(2)) app.act(lobby.id, { id, admin: false }, { type: 'join' });
    expect(() => app.callPlayers(lobby.id, host)).toThrow('already got ten');
  });
});

describe('predictions', () => {
  it('pays by the odds, and gives everything back when a game is voided', () => {
    store.setSeed('p1', 'valorant', 1600);
    const lobby = until('live');
    const match = store.match(1)!;
    const favourite = match.winChance > 0.5 ? 0 : 1;
    const underdog = app.bet(1, 'fan', favourite === 0 ? 1 : 0, 200);
    const safe = app.bet(1, 'extra', favourite, 200);
    expect(underdog.pays).toBeGreaterThan(400);
    expect(safe.pays).toBeLessThan(400);
    expect(app.points('fan')).toEqual({ points: 1000, free: 800 });

    finish(lobby, favourite === 0 ? [5, 13] : [13, 5]);
    expect(app.points('fan').points).toBe(800 + underdog.pays);
    expect(app.points('extra').points).toBe(800);
    expect(app.predictors().map((p) => [p.playerId, p.right, p.wrong])).toEqual([['fan', 1, 0], ['extra', 0, 1]]);

    app.correctScore(1, favourite === 0 ? [13, 5] : [5, 13]);
    expect(app.points('fan').points).toBe(800);
    app.setVoid(1, true);
    expect(app.points('fan')).toEqual({ points: 1000, free: 1000 });
  });

  it('can be changed until it closes, but never by the players or for more than they have', () => {
    const lobby = until('live');
    expect(() => app.bet(1, 'p3', 0, 50)).toThrow("You're playing");
    for (const stake of [0, -5, 1.5, 1001, '50', null]) expect(() => app.bet(1, 'fan', 0, stake)).toThrow();
    for (const team of [2, '0', null]) expect(() => app.bet(1, 'fan', team, 50)).toThrow('Pick a team');
    app.bet(1, 'fan', 0, 1000);
    app.bet(1, 'fan', 1, 900); // What was on it is free again.
    expect(app.bets(1)).toMatchObject([{ team: 1, stake: 900 }]);
    later(BETTING_MS + 1);
    expect(() => app.bet(1, 'fan', 0, 50)).toThrow('closed');
    app.act(lobby.id, host, { type: 'cancel' });
    expect(app.points('fan')).toEqual({ points: 1000, free: 1000 });
  });

  it('never leaves anyone broke', () => {
    const bet = (matchId: number, stake: number, winner: 0 | 1 | null): StoredBet => ({ matchId, playerId: 'fan', team: 0, stake, chance: 0.5, winner });
    expect(predictors([bet(1, 1000, 1)])[0]).toMatchObject({ points: 100, wrong: 1 });
    expect(predictors([bet(1, 1000, 1), bet(2, 100, 0), bet(3, 150, null)])[0]).toEqual({ playerId: 'fan', points: 200, riding: 150, right: 1, wrong: 1 });
  });
});

describe('MVPs, recaps and head to head', () => {
  it('counts the same MVPs in lists as on the match page', async () => {
    ids.forEach(link);
    for (let i = 0; i < 4; i++) {
      const lobby = until('live');
      const external = game(lobby.teams);
      // Ties on purpose: the same score for three people on two teams.
      for (const at of [0, i + 1, 9 - i]) Object.assign(external.players[at]!, { acs: 300, kills: 25 + (at % 2) });
      history = [external];
      await app.checkMatches(lobby.matchId);
      later(HOUR / 2);
    }
    const counted = new Map<string, number>();
    for (const match of store.finished('valorant')) counted.set(match.mvp!, (counted.get(match.mvp!) ?? 0) + 1);
    expect([...counted.values()].reduce((a, b) => a + b, 0)).toBe(4);
    for (const card of app.players()) expect(card.mvps).toBe(counted.get(card.id) ?? 0);
    for (const row of store.ladder('valorant', 0, Date.now() + 1)) expect(row.mvps).toBe(counted.get(row.playerId) ?? 0);
  });

  const line = (playerId: string, team: 0 | 1, acs: number | null, eloDelta: number) =>
    ({ playerId, team, acs, eloDelta, kills: acs && 20, deaths: 10, assists: 5 }) as unknown as MatchLine;
  const match = (id: number, score: [number, number], lines: MatchLine[]) =>
    ({ id, status: 'done', score, lines, map: 'Bind', endedAt: id, teamNames: ['Kai', 'Dex'], mvp: mvpOf({ score, lines }) }) as unknown as MatchSummary;

  it('hands out awards, and leaves out the ones nobody earned', () => {
    const games = [
      match(1, [13, 11], [line('a', 0, 200, 10), line('b', 1, 300, -10)]),
      match(2, [13, 2], [line('a', 0, 250, 12), line('b', 1, 210, -12)]),
      match(3, [14, 12], [line('a', 0, 260, 9), line('b', 1, 190, -9)]),
    ];
    const found = Object.fromEntries(awards(games, 'night').map((award) => [award.kind, award]));
    expect(found.mvp).toMatchObject({ title: 'MVP of the night', playerId: 'a', value: '2 MVPs', note: '237 ACS on average' });
    expect(found.climber).toMatchObject({ playerId: 'a', value: '+31 Elo', note: '3W 0L' });
    expect(found.game).toMatchObject({ playerId: 'b', matchId: 1, value: '300 ACS', note: '20/10/5 on Bind' });
    expect(found.streak).toMatchObject({ playerId: 'a', value: '3 in a row' });
    expect(found.beating).toMatchObject({ playerId: null, matchId: 2, value: '13–2', note: 'Kai over Dex on Bind' });
    expect(awards([match(1, [5, 13], [line('a', 0, null, -10), line('b', 1, null, 10)])], 'act').map((a) => a.kind)).toEqual(['climber', 'beating']);
    expect(awards([], 'act')).toEqual([]);
  });

  it('knows which games belong to the same night', () => {
    const at = (start: number) => ({ startedAt: start * HOUR, endedAt: (start + 0.7) * HOUR });
    // Past midnight is still the same night, and the next evening is not.
    expect(nights([at(20), at(21), at(25), at(44), at(45)]).map((n) => n.length)).toEqual([3, 2]);
    expect(nights([])).toEqual([]);
  });

  it('posts a recap once the night is over, and again only if people kept playing', () => {
    const recap = vi.fn();
    app.on('night', recap);
    const play = () => {
      finish(until('live'));
      later(40 * 60_000);
    };
    play();
    later(HOUR);
    app.checkRecaps();
    expect(recap).not.toHaveBeenCalled(); // One game isn't a night.
    play();
    app.checkRecaps();
    expect(recap).not.toHaveBeenCalled(); // They might still be going.
    later(10 * 60_000);
    app.checkRecaps();
    app.checkRecaps();
    expect(recap).toHaveBeenCalledTimes(1);
    expect(recap.mock.calls[0]![0].matches).toHaveLength(2);
    play();
    later(10 * 60_000);
    const lobby = app.create('p0');
    app.checkRecaps();
    expect(recap).toHaveBeenCalledTimes(1); // A fresh lobby means more is coming.
    app.act(lobby.id, host, { type: 'cancel' });
    app.checkRecaps();
    expect(recap).toHaveBeenCalledTimes(2);
    expect(recap.mock.calls[1]![0].matches.map((m: MatchSummary) => m.id)).toEqual([1, 2, 3]);
    later(20 * HOUR);
    app.checkRecaps();
    expect(recap).toHaveBeenCalledTimes(2);
    expect(app.night(2)!.matches).toHaveLength(3);
    expect(app.night(99)).toBeNull();
  });

  it('posts the final standings when an act ends, but not for one that was over before', () => {
    const act = (id: string, start: number, end: number) => ({ id, name: id, start, end });
    const now = Date.now();
    let acts = [act('two', now - HOUR, now + 20 * HOUR), act('one', 0, now - HOUR)];
    vi.spyOn(app.content, 'acts').mockImplementation(() => acts);
    const ended = vi.fn();
    app.on('act', ended);
    app.checkRecaps();
    finish(until('live'));
    later(21 * HOUR);
    acts = [act('three', now + 20 * HOUR, now + 90 * HOUR), ...acts];
    app.checkRecaps();
    app.checkRecaps();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended.mock.calls[0]![0].id).toBe('two');
    expect(ended.mock.calls[0]![1]).toHaveLength(10);
  });

  it('compares two people from both sides', async () => {
    ids.forEach(link);
    const lobby = until('live');
    history = [game(lobby.teams)];
    await app.checkMatches(1);
    const [[a, mate], [b]] = lobby.teams as [string[], string[]];
    expect(app.versus(a!, b!)).toMatchObject({ against: [{ wins: 1, acs: 260, mvps: 1 }, { wins: 0, acs: 259, mvps: 0 }], together: { games: 0, wins: 0 } });
    expect(app.versus(b!, a!)!.against.map((side) => side.wins)).toEqual([0, 1]);
    expect(app.versus(a!, mate!)).toMatchObject({ against: [{ wins: 0, acs: null }, { wins: 0, acs: null }], together: { games: 1, wins: 1 } });
    expect(app.versus(a!, a!)).toBeNull();
    expect(app.versus(a!, 'nobody')).toBeNull();
  });
});

describe('backups', () => {
  it('keeps one complete copy a day for two weeks, and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tenmans-test-'));
    const file = new Store(join(dir, 'tenmans.db'));
    const backups = new Backups(file, join(dir, 'backups'));
    expect(backups.status()).toEqual({ latest: null, days: 0 });
    writeFileSync(join(dir, 'keep.txt'), '');
    for (let day = 0; day < 20; day++) {
      file.savePlayer(`day${day}`, 'Someone', null);
      backups.run();
      backups.run();
      later(24 * HOUR);
    }
    const days = readdirSync(join(dir, 'backups')).sort();
    expect(days).toHaveLength(14);
    expect(days.at(-1)).toBe('tenmans-2027-01-19.db');
    expect(backups.status().days).toBe(14);
    const copy = new DatabaseSync(join(dir, 'backups', days.at(-1)!), { readOnly: true });
    expect(copy.prepare('SELECT count(*) AS n FROM players').get()).toEqual({ n: 20 });
    copy.close();
    // It opens as a normal database, which is all restoring takes.
    const restored = new Store(join(dir, 'backups', days[0]!));
    expect(restored.player('day0')!.name).toBe('Someone');
    restored.close();
    file.close();
    expect(existsSync(join(dir, 'keep.txt'))).toBe(true);
    rmSync(dir, { recursive: true });
  });

  it('keeps the last good copy when a new one fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tenmans-test-'));
    const file = new Store(join(dir, 'tenmans.db'));
    const backups = new Backups(file, join(dir, 'backups'));
    backups.run();
    vi.spyOn(file, 'copyTo').mockImplementation(() => {
      throw new Error('disk full');
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    backups.run();
    expect(quiet).toHaveBeenCalled();
    expect(backups.status().days).toBe(1);
    file.close();
    rmSync(dir, { recursive: true });
  });
});
