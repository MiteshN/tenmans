import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BestOf, LobbyAction } from '../shared/types.ts';
import { App, lineUp } from '../server/app.ts';
import { mapStep, remainingMaps, undrafted, turnOf } from '../server/core/lobby.ts';
import { Store } from '../server/db.ts';
import { lobbyMessage, parseCustomId, resultMessage } from '../server/discord/panel.ts';
import { safePath } from '../server/http/auth.ts';
import { GameContent, parseActs } from '../server/stats/content.ts';
import { mapRecord } from '../server/core/maps.ts';
import { HenrikStats, parseMatch, parseStored, tallyAgents, tallyMaps, type PlayedGame, type RawMatch } from '../server/stats/henrik.ts';
import { noStats, parseRiotId, tierName, type ExternalMatch, type StatsProvider } from '../server/stats/provider.ts';

const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
let store: Store;
let app: App;
let history: ExternalMatch[];

beforeEach(() => {
  store = new Store(':memory:');
  history = [];
  const stats: StatsProvider = {
    ...noStats,
    enabled: true,
    account: async (name, tag) => ({ puuid: `u-${name}`, handle: `${name}#${tag}`, region: 'na' }),
    rank: async () => ({ tier: 18, rr: 10, peakTier: 18 }),
    customGames: async () => history,
  };
  app = new App(store, stats, new GameContent(store, stats));
  for (const id of ids) app.seen({ id, name: `Player ${id}`, avatar: null });
});

const link = () => {
  ids.forEach((id, i) =>
    store.saveAccount('valorant', {
      playerId: id, puuid: `u-${id}`, handle: `${id}#x`, region: 'na', tier: 3 + i, tierName: '', rr: 0, peakTier: 3, peakTierName: '', updatedAt: i,
    }),
  );
};

function playToLive(bestOf: BestOf = 1) {
  let lobby = app.create('p0', { mapMethod: 'random', bestOf });
  const act = (who: string, action: LobbyAction) => (lobby = app.act(lobby.id, { id: who, admin: false }, action));
  for (const id of ids.slice(1)) act(id, { type: 'join' });
  act('p0', { type: 'start' });
  while (lobby.status === 'drafting') act(lobby.captains![turnOf(lobby)!], { type: 'pick', playerId: undrafted(lobby)[0]! });
  return { lobby, act };
}

const external = (teams: [string[], string[]], over: Partial<ExternalMatch> = {}): ExternalMatch => ({
  id: 'ext-1',
  map: 'Haven',
  startedAt: Date.now(),
  endedAt: Date.now(),
  score: { Red: 7, Blue: 13 },
  players: teams.flatMap((team, t) =>
    team.map((id, i) => ({
      puuid: `u-${id}`, handle: id, side: t === 0 ? ('Blue' as const) : ('Red' as const), agent: 'a', kills: 20 - i, deaths: 14, assists: 3,
      acs: 260 - i * 20, adr: 150, hs: 0.2, firstKills: 1,
    })),
  ),
  fights: { duels: [], clutches: [], aces: [] },
  ...over,
});

describe('a game night', () => {
  it('records a score entered by hand and updates the ladder', () => {
    const { lobby, act } = playToLive();
    expect(lobby.matchId).toBe(1);
    act(lobby.captains![0], { type: 'report', score: [13, 5] });
    act(lobby.captains![1], { type: 'confirm' });
    expect(app.activeLobbies()).toEqual([]);
    const match = store.match(1)!;
    expect(match).toMatchObject({ status: 'done', score: [13, 5], hasScoreboard: false });
    const winner = app.players().find((p) => p.id === lobby.teams[0][0])!;
    expect(winner).toMatchObject({ elo: 1018, games: 1, wins: 1, streak: 1, form: [true] });
    expect(app.players().reduce((sum, p) => sum + p.elo, 0)).toBe(10_000);
  });

  it('finds the finished game by itself, with teams the right way round', async () => {
    link();
    const { lobby } = playToLive();
    history = [external(lobby.teams)];
    expect(await app.checkMatches(1)).toBe(true);
    const match = store.match(1)!;
    expect(match).toMatchObject({ status: 'done', score: [13, 7], map: 'Haven', hasScoreboard: true });
    const gains = lobby.teams[0].map((id) => match.lines.find((l) => l.playerId === id)!.eloDelta);
    expect(gains[0]).toBeGreaterThan(gains[4]!);
    expect(gains[4]).toBeGreaterThan(0);
    // The same game can't count twice.
    playToLive();
    expect(await app.checkMatches(2)).toBe(false);
  });

  it('works Elo out again by the agents people played, once their roles are known', async () => {
    link();
    const { lobby } = playToLive();
    const game = external(lobby.teams);
    history = [{ ...game, players: game.players.map((p, i) => ({ ...p, agent: i === 0 ? 'fade' : 'jett', acs: 200 })) }];
    await app.checkMatches(1);
    const gain = (i: number) => store.match(1)!.lines.find((l) => l.playerId === lobby.teams[0][i])!.eloDelta;
    expect(gain(0)).toBe(gain(1));
    const before = gain(0);
    store.setSetting('content', { agents: [{ id: 'fade', name: 'Fade', role: 'Initiator' }, { id: 'jett', name: 'Jett', role: 'Duelist' }], maps: [], acts: [], rankSet: null });
    store.replay('valorant');
    expect(gain(0)).toBeGreaterThan(before);
    expect(gain(1)).toBeLessThan(before);
    expect(app.players().find((p) => p.id === lobby.teams[0][0])!.elo).toBe(1000 + gain(0));
    const once = store.match(1)!.lines;
    store.replay('valorant');
    expect(store.match(1)!.lines).toEqual(once);
  });

  it('only asks the stats service once when people mash "Check now"', async () => {
    link();
    playToLive();
    const asked = vi.spyOn(app.stats, 'customGames');
    expect(await app.checkNow(1)).toBe(false);
    await expect(app.checkNow(1)).rejects.toThrow('Just checked');
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('adds the scoreboard later when the score was typed in first', async () => {
    link();
    const { lobby, act } = playToLive();
    act(lobby.captains![0], { type: 'report', score: [13, 7] });
    act(lobby.captains![1], { type: 'confirm' });
    history = [external(lobby.teams)];
    expect(await app.checkMatches(1)).toBe(true);
    expect(store.match(1)).toMatchObject({ hasScoreboard: true, score: [13, 7] });
  });

  it('undoes a voided match completely, and can bring it back', () => {
    const { lobby, act } = playToLive();
    act(lobby.captains![0], { type: 'report', score: [13, 5] });
    act(lobby.captains![1], { type: 'confirm' });
    const before = app.players();
    app.setVoid(1, true);
    expect(app.players().every((p) => p.elo === 1000 && p.games === 0)).toBe(true);
    app.setVoid(1, false);
    expect(app.players()).toEqual(before);
  });

  it('forgets the match when a live lobby is restarted', () => {
    const { lobby, act } = playToLive();
    act('p0', { type: 'reset' });
    expect(store.match(lobby.matchId!)).toBeNull();
    expect(app.lobby(lobby.id)).toMatchObject({ status: 'open', matchId: null });
  });

  it('survives a restart with the lobby intact', () => {
    const { lobby } = playToLive();
    const again = new App(store, noStats, new GameContent(store, noStats));
    expect(again.activeLobbies()).toEqual([lobby]);
  });

  it('keeps people in one lobby at a time', () => {
    const first = app.create('p0');
    app.create('p1');
    expect(() => app.create('p0')).toThrow('already in a lobby');
    expect(() => app.act(first.id, { id: 'p1', admin: false }, { type: 'join' })).toThrow('another lobby');
  });

  it('starts from Valorant rank, but never overwrites earned Elo', async () => {
    await app.linkRiot('p0', 'Someone#NA1');
    expect(app.players()[0]).toMatchObject({ id: 'p0', elo: 1300, riot: { tierName: 'Diamond 1' } });
    await expect(app.linkRiot('p1', 'Someone#NA1')).rejects.toThrow('already linked');
    const { lobby, act } = playToLive();
    act(lobby.captains![0], { type: 'report', score: [13, 5] });
    act(lobby.captains![1], { type: 'confirm' });
    const elo = store.rating('p3', 'valorant').elo;
    await app.linkRiot('p3', 'Other#NA1');
    expect(store.rating('p3', 'valorant').elo).toBe(elo);
  });

  it('splits the ladder by period', () => {
    const { lobby, act } = playToLive();
    act(lobby.captains![0], { type: 'report', score: [13, 5] });
    act(lobby.captains![1], { type: 'confirm' });
    const now = Date.now();
    expect(store.ladder('valorant', now - 1000, now + 1000)).toHaveLength(10);
    expect(store.ladder('valorant', 0, now - 60_000)).toEqual([]);
    expect(store.ladder('valorant', 0, now + 1000).reduce((sum, row) => sum + row.gained, 0)).toBe(0);
  });
});

describe('a series night', () => {
  const settle = (lobbyId: string, score: [number, number]) => {
    const { captains } = app.lobby(lobbyId);
    app.act(lobbyId, { id: captains![0], admin: false }, { type: 'report', score });
    app.act(lobbyId, { id: captains![1], admin: false }, { type: 'confirm' });
  };

  it('keeps the teams, counts every map for Elo and ends when it is decided', () => {
    const { lobby } = playToLive(3);
    const finished: number[] = [];
    app.on('match', (match, kind) => kind === 'finished' && finished.push(match.id));
    settle(lobby.id, [13, 5]);
    const second = app.lobby(lobby.id);
    expect(second).toMatchObject({ status: 'live', matchId: 2, map: lobby.maps[1]!.map, teams: lobby.teams });
    // Map 2 starts from the Elo that map 1 left behind.
    expect(store.match(2)!.lines.find((l) => l.playerId === lobby.teams[0][0])!.eloBefore).toBe(1018);
    expect(store.match(2)!.winChance).toBeGreaterThan(0.5);
    settle(lobby.id, [7, 13]);
    settle(lobby.id, [13, 11]);

    expect(finished).toEqual([1, 2, 3]);
    expect(app.activeLobbies()).toEqual([]);
    expect(store.match(3)!.series).toMatchObject({ id: 1, bestOf: 3, wins: [2, 1] });
    expect(store.match(1)!.series!.maps.map((m) => m.score)).toEqual([[13, 5], [7, 13], [13, 11]]);
    expect(app.players().find((p) => p.id === lobby.teams[0][0])).toMatchObject({ games: 3, wins: 2, losses: 1 });
    expect(app.players().reduce((sum, p) => sum + p.elo, 0)).toBeGreaterThan(9_990);
  });

  it('leaves single games out of any series', () => {
    const { lobby } = playToLive();
    settle(lobby.id, [13, 5]);
    expect(store.match(1)!.series).toBeNull();
  });

  it('finds each map by itself, even when the next one began before the result came in', async () => {
    link();
    const { lobby } = playToLive(3);
    const [first, second] = lobby.maps;
    const start = store.match(1)!.startedAt;
    const game = (id: string, map: string, startedAt: number) => external(lobby.teams, { id, map, startedAt });
    // Map 1's score is typed in, so its game stays in the history without belonging to a match.
    settle(lobby.id, [13, 7]);
    history = [game('g1', first!.map, start)];
    expect(await app.checkMatches(2)).toBe(false);
    expect(app.lobby(lobby.id)).toMatchObject({ status: 'live', matchId: 2 });

    // Map 2 really started well before the site heard that map 1 was over.
    const late = { ...store.match(2)!, startedAt: start + 20 * 60_000 };
    const puuids = new Map(ids.map((id) => [id, `u-${id}`]));
    expect(lineUp(late, game('g2', second!.map, start + 2 * 60_000), puuids)).not.toBeNull();

    history = [game('g2', second!.map, start + 60_000), ...history];
    expect(await app.checkMatches(1)).toBe(true);
    expect(store.match(1)!.hasScoreboard).toBe(true);
    expect(await app.checkMatches(2)).toBe(true);
    expect(store.match(2)).toMatchObject({ status: 'done', score: [13, 7], map: second!.map });
    expect(app.activeLobbies()).toEqual([]);
  });

  it('keeps finished maps when the rest gets cancelled', () => {
    const { lobby, act } = playToLive(5);
    settle(lobby.id, [13, 5]);
    act('p0', { type: 'cancel' });
    expect(store.match(1)!.series).toMatchObject({ wins: [1, 0], maps: [{ matchId: 1 }] });
    expect(store.match(2)).toBeNull();
  });

  it("won't change a map's result while the series depends on it", () => {
    const { lobby } = playToLive(3);
    settle(lobby.id, [13, 5]);
    expect(() => app.correctScore(1, [5, 13])).toThrow('still being played');
    expect(() => app.setVoid(1, true)).toThrow('still being played');
    settle(lobby.id, [13, 5]);
    app.setVoid(1, true);
    expect(store.match(2)!.series!.wins).toEqual([1, 0]);
  });

  it('posts every result in the channel the lobby was opened in', () => {
    const { lobby } = playToLive(3);
    store.setLobbyMessage(lobby.id, 'channel', 'message');
    settle(lobby.id, [13, 5]);
    settle(lobby.id, [13, 5]);
    for (const id of [1, 2]) expect(store.lobbyMessageForMatch(id)).toEqual({ channelId: 'channel', messageId: 'message' });
    const card = (playing: boolean, id: number) => JSON.stringify(resultMessage(store.match(id)!, 'https://example.test', playing));
    expect(card(false, 2)).toContain('wins the series 2-0');
    expect(card(false, 2)).toContain('Play again');
    expect(card(true, 1)).not.toContain('Play again');
  });

  it('upgrades a database from before series without losing any games', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tenmans-test-'));
    const path = join(dir, 'old.db');
    const old = new Store(path);
    old.savePlayer('p0', 'Zero', null);
    old.close();
    // Take it back to version 1.
    const raw = new DatabaseSync(path);
    raw.exec("DROP INDEX matches_by_series; ALTER TABLE matches DROP COLUMN series_id; ALTER TABLE matches DROP COLUMN best_of; PRAGMA user_version = 1;");
    raw.exec('ALTER TABLE players DROP COLUMN prefer_id; ALTER TABLE players DROP COLUMN avoid_id; ALTER TABLE accounts DROP COLUMN played; ALTER TABLE accounts DROP COLUMN played_at;');
    raw.exec('DROP TABLE bets; ALTER TABLE players DROP COLUMN pings; ALTER TABLE match_players DROP COLUMN played_as;');
    raw.exec('DROP TABLE duels; ALTER TABLE match_players DROP COLUMN clutches; ALTER TABLE match_players DROP COLUMN aces;');
    raw.exec("INSERT INTO matches (game, status, map, score_a, score_b, started_at, ended_at) VALUES ('valorant', 'done', 'Bind', 13, 4, 1, 2)");
    raw.close();
    const upgraded = new Store(path);
    expect(upgraded.match(1)).toMatchObject({ map: 'Bind', score: [13, 4], series: null });
    expect(upgraded.player('p0')!.name).toBe('Zero');
    upgraded.close();
    // The way it was is still there, in case the update went wrong.
    const before = new DatabaseSync(join(dir, 'backups', 'before-update-6.db'), { readOnly: true });
    expect(before.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(before.prepare('SELECT map FROM matches').get()).toEqual({ map: 'Bind' });
    before.close();
    new Store(path).close();
    rmSync(dir, { recursive: true });
  });
});

describe('matching a custom game to a lobby', () => {
  const puuids = new Map(ids.map((id) => [id, `u-${id}`]));
  const setup = () => {
    const { lobby } = playToLive();
    return { teams: lobby.teams, match: store.match(1)! };
  };

  it('ignores earlier, abandoned and unrelated games', () => {
    const { teams, match } = setup();
    expect(lineUp(match, external(teams, { startedAt: match.startedAt - 40 * 60_000 }), puuids)).toBeNull();
    expect(lineUp(match, external(teams, { score: { Red: 3, Blue: 2 } }), puuids)).toBeNull();
    expect(lineUp(match, external([['x1', 'x2'], ['x3']]), puuids)).toBeNull();
  });

  it('refuses a game with different teams', () => {
    const { teams, match } = setup();
    const mixed: [string[], string[]] = [[...teams[0].slice(0, 3), ...teams[1].slice(0, 2)], [...teams[1].slice(2), ...teams[0].slice(3)]];
    expect(lineUp(match, external(mixed), puuids)).toBeNull();
  });

  it('works out who the one unlinked player is', () => {
    const { teams, match } = setup();
    const missing = teams[0][2]!;
    const result = lineUp(match, external(teams), new Map([...puuids].filter(([id]) => id !== missing)))!;
    expect(result.stats.size).toBe(10);
    expect(result.stats.get(missing)!.acs).toBe(220);
  });
});

describe('stats parsing', () => {
  it('reads Riot IDs', () => {
    expect(parseRiotId('  Some Name #NA1 ')).toEqual({ name: 'Some Name', tag: 'NA1' });
    // A space inside the tag is allowed, and counts towards its five characters.
    expect(parseRiotId('Name#NUM 1 ')).toEqual({ name: 'Name', tag: 'NUM 1' });
    for (const bad of ['', 'NoTag', 'a#NA1', 'Name#', 'Name# A ', 'Name#AB CDE', 'Name#TOOLONG', 'A#B#C']) expect(() => parseRiotId(bad)).toThrow('Riot ID');
  });

  it('names tiers', () => {
    expect([0, 3, 12, 20, 24, 27].map(tierName)).toEqual(['Unranked', 'Iron 1', 'Gold 1', 'Diamond 3', 'Immortal 1', 'Radiant']);
  });

  it('turns a raw match into per-round numbers and first kills', () => {
    const raw: RawMatch = {
      metadata: { match_id: 'm', map: { name: 'Bind' }, game_length_in_ms: 1000, started_at: '2026-12-30T20:00:00Z', is_completed: true },
      players: [
        {
          puuid: 'a', name: 'A', tag: '1', team_id: 'Red', agent: { id: 'jett' },
          stats: { score: 5000, kills: 20, deaths: 10, assists: 2, headshots: 10, bodyshots: 25, legshots: 5, damage: { dealt: 3000 } },
        },
      ],
      teams: [{ team_id: 'Red', rounds: { won: 13, lost: 7 } }, { team_id: 'Blue', rounds: { won: 7, lost: 13 } }],
      kills: [
        { round: 0, time_in_round_in_ms: 900, killer: { puuid: 'b' }, victim: { puuid: 'a' } },
        { round: 0, time_in_round_in_ms: 400, killer: { puuid: 'a' }, victim: { puuid: 'b' } },
        { round: 1, time_in_round_in_ms: 100, killer: { puuid: 'a' }, victim: { puuid: 'b' } },
      ],
      rounds: [{ id: 0, winning_team: 'Red' }, { id: 1, winning_team: 'Red' }],
    };
    const match = parseMatch(raw)!;
    expect(match).toMatchObject({ map: 'Bind', score: { Red: 13, Blue: 7 } });
    expect(match.players[0]).toMatchObject({ acs: 250, adr: 150, hs: 0.25, firstKills: 2 });
    expect(parseMatch({ ...raw, metadata: { ...raw.metadata, is_completed: false } })).toBeNull();
  });

  it('keeps real acts only, newest first', () => {
    const season = (uuid: string, title: string, type: string | null, startTime: string) => ({ uuid, title, displayName: '', type, startTime, endTime: startTime });
    const acts = parseActs([
      season('0', 'CLOSED BETA', 'EAresSeasonType::Act', '1970-01-01T00:00:00Z'),
      season('1', 'V26 // ACT V', 'EAresSeasonType::Act', '2026-08-19T00:00:00Z'),
      season('2', 'V26 // ACT VI', 'EAresSeasonType::Act', '2026-10-14T00:00:00Z'),
      season('3', 'V26', null, '2026-06-24T00:00:00Z'),
    ]);
    expect(acts.map((act) => act.name)).toEqual(['V26 Act VI', 'V26 Act V']);
  });
});

describe('what people play', () => {
  const act = { id: 'act-6', name: 'V26 Act VI', start: 0, end: 1 };
  const game = (agent: string, over: Partial<PlayedGame> = {}): PlayedGame => ({
    id: `g${Math.random()}`, at: 1, act: act.id, map: null, agent, rounds: 20, won: true, score: 4000, kills: 15, deaths: 10, ...over,
  });

  it('counts this act only, most played first', () => {
    const games = [game('jett'), game('sova', { won: false }), game('sova'), game('sova'), game('jett', { act: 'old' }), game('jett', { act: 'old' }), game('jett')];
    expect(tallyAgents(games, act, 'ranked')).toEqual({
      queue: 'ranked', act: 'V26 Act VI', games: 5,
      agents: [
        { agent: 'sova', games: 3, wins: 2, acs: 200, kd: 1.5 },
        { agent: 'jett', games: 2, wins: 2, acs: 200, kd: 1.5 },
      ],
    });
  });

  it('uses their latest games early in an act, and never counts one twice', () => {
    const same = game('sova', { id: 'x' });
    const tally = tallyAgents([same, same, game('jett', { act: 'old' }), game('jett', { act: 'old' })], act, 'ranked')!;
    expect(tally).toMatchObject({ act: null, games: 3 });
    expect(tally.agents[0]).toMatchObject({ agent: 'jett', games: 2 });
    expect(tallyAgents([], act, 'ranked')).toBeNull();
  });

  it('reads a stored match from the right side', () => {
    const stored = {
      meta: { id: 'm', map: { name: 'Ascent' }, started_at: '2026-12-28T05:50:21Z', season: { id: 'act-6' } },
      stats: { team: 'Blue', character: { id: 'sova' }, score: 3897, kills: 16, deaths: 11 },
      teams: { red: 13, blue: 7 },
    };
    expect(parseStored(stored)).toMatchObject({ id: 'm', act: 'act-6', map: 'Ascent', agent: 'sova', rounds: 20, won: false });
    expect(parseStored({ ...stored, teams: { red: null, blue: null } })).toBeNull();
  });

  it('asks for unrated games only when someone never plays ranked', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url.replace(/^.*?(stored-matches|matches).*mode=(\w+).*$/, '$1 $2'));
      const row = { meta: { id: url, started_at: '2026-12-28T05:50:21Z', season: { id: 'act-6' } }, stats: { team: 'Red', character: { id: 'sage' }, score: 1, kills: 1, deaths: 1 }, teams: { red: 13, blue: 7 } };
      return Response.json({ data: url.includes('stored') && url.includes('unrated') ? [row] : [] });
    });
    expect(await new HenrikStats('key').agents('u', 'na', act)).toMatchObject({ queue: 'unrated', act: null, agents: [{ agent: 'sage' }] });
    expect(asked).toEqual(['stored-matches competitive', 'matches competitive', 'stored-matches unrated', 'matches unrated']);
    vi.unstubAllGlobals();
  });

  it('balances teams on the roles people play, without anyone setting them', () => {
    const content = app.content as unknown as { content: { agents: { id: string; name: string; role: string }[] } };
    content.content.agents = [{ id: 'jett', name: 'Jett', role: 'Duelist' }, { id: 'omen', name: 'Omen', role: 'Controller' }, { id: 'sage', name: 'Sage', role: 'Sentinel' }];
    link();
    const plays = (id: string, games: Record<string, number>) => {
      const agents = Object.entries(games).map(([agent, n]) => ({ agent, games: n, wins: 0, acs: 200, kd: 1 }));
      store.saveAgents('valorant', `u-${id}`, 1, { queue: 'ranked', act: null, games: 10, agents, maps: [] });
    };
    ids.forEach((id, i) => plays(id, i < 2 ? { omen: 10 } : { jett: 10 }));
    const teams = () => {
      const lobby = app.create('p0', { mode: 'balanced' });
      for (const id of ids.slice(1)) app.act(lobby.id, { id, admin: false }, { type: 'join' });
      app.act(lobby.id, { id: 'p0', admin: false }, { type: 'start' });
      const { options } = app.lobby(lobby.id);
      app.act(lobby.id, { id: 'p0', admin: false }, { type: 'cancel' });
      return options[0]!.teams;
    };
    expect(teams()[0].filter((id) => id === 'p0' || id === 'p1')).toHaveLength(1);

    // What they add themselves comes on top, and never hides what they play.
    app.setChoices('p0', { roles: ['Sentinel', 'Controller'] });
    plays('p0', { jett: 6, omen: 4 });
    expect(app.players().find((p) => p.id === 'p0')).toMatchObject({ playedRoles: ['Duelist', 'Controller'], roles: ['Duelist', 'Controller', 'Sentinel'], position: 'Duelist' });
  });

  it('counts wins per map over six months, and lets nobody count for too much', () => {
    const DAY = 24 * 60 * 60_000;
    const now = 1000 * DAY;
    const on = (map: string | null, daysAgo: number, won: boolean, id?: string) => game('jett', { map, at: now - daysAgo * DAY, won, ...(id ? { id } : {}) });
    const games = [
      on('Bind', 1, true, 'same'), on('Bind', 1, true, 'same'), on('Bind', 170, false), on('Bind', 181, true), on(null, 1, true),
      // The latest twenty are losses. The older wins don't fit any more.
      ...Array.from({ length: 30 }, (_, i) => on('Haven', 1 + i, i >= 20)),
    ];
    expect(tallyMaps(games, now)).toEqual([{ map: 'Bind', games: 2, wins: 1 }, { map: 'Haven', games: 20, wins: 0 }]);
  });

  it('adds ranked games and 10-mans together for each map', async () => {
    link();
    const play = (map: string, score: [number, number], status = 'done') => {
      const raw = store as unknown as { db: DatabaseSync };
      const { lastInsertRowid: id } = raw.db.prepare("INSERT INTO matches (game, status, map, score_a, score_b, started_at, ended_at) VALUES ('valorant', ?, ?, ?, ?, 1, 2)").run(status, map, ...score);
      ids.forEach((player, i) => raw.db.prepare('INSERT INTO match_players (match_id, player_id, team, slot, elo_before, elo_delta) VALUES (?, ?, ?, ?, 0, 0)').run(id, player, i < 5 ? 0 : 1, i % 5));
    };
    play('Ascent', [13, 5]);
    play('Ascent', [13, 9]);
    play('Ascent', [4, 13]);
    play('Ascent', [13, 0], 'void');
    play('Bind', [2, 13]);
    store.saveAgents('valorant', 'u-p0', 1, { queue: 'ranked', act: null, games: 9, agents: [], maps: [{ map: 'Ascent', games: 8, wins: 2 }] });
    const maps = Object.fromEntries(app.players().map((p) => [p.id, Object.fromEntries(p.maps.map((m) => [m.map, [m.wins, m.games]]))]));
    expect(maps.p0).toEqual({ Ascent: [4, 11], Bind: [0, 1] });
    expect(maps.p7).toEqual({ Ascent: [1, 3], Bind: [1, 1] });
    expect(app.players().find((p) => p.id === 'p0')!.played).not.toHaveProperty('maps');

    const find = (id: string) => app.players().find((p) => p.id === id);
    expect(mapRecord(ids.slice(0, 5), 'Ascent', find)).toEqual({ wins: 12, games: 23, rate: 52 });
    expect(mapRecord(ids.slice(5), 'Ascent', find)).toEqual({ wins: 5, games: 15, rate: 33 });
    expect(mapRecord(['p0', 'nobody'], 'Bind', find)).toEqual({ wins: 0, games: 1, rate: null });
    expect(mapRecord(ids, 'Lotus', find)).toEqual({ wins: 0, games: 0, rate: null });
  });

  it('puts their top agent this act on their card, with the role to match', async () => {
    link();
    const content = app.content as unknown as { content: { agents: { id: string; name: string; role: string }[] } };
    content.content.agents = [{ id: 'jett', name: 'Jett', role: 'Duelist' }, { id: 'omen', name: 'Omen', role: 'Controller' }, { id: 'clove', name: 'Clove', role: 'Controller' }];
    app.stats.agents = async () => ({ ...tallyAgents([game('jett'), game('jett'), game('jett'), game('omen'), game('omen'), game('clove'), game('clove')], act, 'ranked')!, maps: [{ map: 'Ascent', games: 4, wins: 3 }] });
    const card = () => app.players().find((p) => p.id === 'p0')!;
    expect(card()).toMatchObject({ agent: null, position: null, played: null });
    await app.refreshAgents();
    // Jett is the most played agent, but controllers together are the most played role.
    expect(card()).toMatchObject({ agent: 'jett', position: 'Controller', played: { games: 7 }, maps: [{ map: 'Ascent', games: 4, wins: 3 }] });
    app.setChoices('p0', { agent: 'omen' });
    expect(card()).toMatchObject({ agent: 'omen', agentChosen: true, position: 'Controller' });
    // A different Riot account starts over.
    store.saveAccount('valorant', { ...store.accounts('valorant').find((a) => a.playerId === 'p0')!, puuid: 'someone-else' });
    expect(card().played).toBeNull();
  });
});

describe('refreshing a profile', () => {
  const MINUTE = 60_000;
  const card = (id = 'p0') => app.players().find((p) => p.id === id)!;
  const sova = async () => ({ queue: 'ranked' as const, act: null, games: 9, agents: [{ agent: 'sova', games: 9, wins: 5, acs: 200, kd: 1 }], maps: [{ map: 'Bind', games: 9, wins: 5 }] });
  const unlinked = async () => {
    app.unlinkRiot('p0');
    return { tier: 20, rr: 1, peakTier: 20 };
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000 * MINUTE });
    link();
    app.stats.agents = sova;
  });
  afterEach(() => void vi.useRealTimers());

  it('updates rank, agents and maps, and leaves Elo alone', async () => {
    let told = 0;
    app.on('players', () => told++);
    const before = store.rating('p0', 'valorant');
    expect(card()).toMatchObject({ riot: { tier: 3 }, played: null });
    await app.refreshPlayer('p0');
    expect(card()).toMatchObject({ agent: 'sova', maps: [{ map: 'Bind', games: 9, wins: 5 }], riot: { tier: 18, tierName: 'Diamond 1', rr: 10, updatedAt: Date.now() } });
    expect(store.rating('p0', 'valorant')).toEqual(before);
    expect(card('p1').played).toBeNull();
    expect(told).toBe(1);
  });

  it('waits five minutes for the same player, and takes four players a minute', async () => {
    await app.refreshPlayer('p0');
    vi.setSystemTime(Date.now() + 30_000);
    await expect(app.refreshPlayer('p0')).rejects.toThrow('again in 5 minutes');
    for (const id of ['p1', 'p2', 'p3']) await app.refreshPlayer(id);
    await expect(app.refreshPlayer('p4')).rejects.toThrow('Try again in a minute');
    vi.setSystemTime(Date.now() + 30_000);
    await app.refreshPlayer('p4');
    vi.setSystemTime(Date.now() + 3.5 * MINUTE);
    await expect(app.refreshPlayer('p0')).rejects.toThrow('again in 1 minute.');
    vi.setSystemTime(Date.now() + 0.5 * MINUTE);
    await app.refreshPlayer('p0');
  });

  it('keeps what it knew when the stats service is down, and can be tried again after a minute', async () => {
    await app.refreshPlayer('p0');
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app.stats.agents = async () => {
      throw new Error('HenrikDev answered 503 for /secret/path');
    };
    await expect(app.refreshPlayer('p0')).rejects.toThrow("isn't answering right now");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    expect(card()).toMatchObject({ agent: 'sova', played: { games: 9 } });
    app.stats.agents = sova;
    await expect(app.refreshPlayer('p0')).rejects.toThrow('again in 1 minute.');
    vi.setSystemTime(Date.now() + MINUTE);
    await app.refreshPlayer('p0');
  });

  it('gives the next automatic turn to the request limit', async () => {
    const asked: string[] = [];
    app.stats.agents = async (puuid) => (asked.push(puuid), sova());
    await app.refreshPlayer('p0');
    await app.refreshAgents();
    expect(asked).toEqual(['u-p0']);
    vi.setSystemTime(Date.now() + 30_000);
    await app.refreshAgents();
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toBe('u-p0');
  });

  it('never links an account again that was unlinked meanwhile', async () => {
    app.stats.rank = unlinked;
    await app.refreshPlayer('p0');
    expect(card().riot).toBeNull();
    await expect(app.refreshPlayer('p0')).rejects.toThrow('no Riot ID linked');
    await expect(app.refreshPlayer('nobody')).rejects.toThrow('no Riot ID linked');
  });
});

describe('prefer and avoid', () => {
  it('takes one person each, never yourself or the same person twice', () => {
    app.setChoices('p0', { prefer: 'p1', avoid: 'p2' });
    app.setChoices('p0', { roles: ['Duelist'] });
    expect(app.players().find((p) => p.id === 'p0')).toMatchObject({ prefer: 'p1', avoid: 'p2', roles: ['Duelist'], position: 'Duelist' });
    expect(() => app.setChoices('p0', { prefer: 'p0' })).toThrow('yourself');
    expect(() => app.setChoices('p0', { prefer: 'p2' })).toThrow('same person');
    expect(() => app.setChoices('p0', { avoid: 'nobody' })).toThrow("doesn't exist");
    app.setChoices('p0', { prefer: null });
    expect(app.players().find((p) => p.id === 'p0')).toMatchObject({ prefer: null, avoid: 'p2' });
  });

  it('reaches the teams people vote on', () => {
    app.setChoices('p0', { prefer: 'p1', avoid: 'p2' });
    let lobby = app.create('p0', { mode: 'balanced' });
    for (const id of ids.slice(1)) lobby = app.act(lobby.id, { id, admin: false }, { type: 'join' });
    lobby = app.act(lobby.id, { id: 'p0', admin: false }, { type: 'start' });
    const [best] = lobby.options;
    expect(best!.wishes).toEqual({ met: 2, total: 2 });
    const mine = best!.teams.find((team) => team.includes('p0'))!;
    expect(mine).toContain('p1');
    expect(mine).not.toContain('p2');
  });
});

describe('looking up a Riot ID', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (routes: Record<string, [number, unknown]>) => {
    const asked = vi.fn(async (url: string, _init: RequestInit) => {
      const [status, data] = routes[Object.keys(routes).find((part) => url.includes(part))!]!;
      return new Response(JSON.stringify({ status, data }), { status });
    });
    vi.stubGlobal('fetch', asked);
    return asked;
  };

  it('gets the account, then its current and peak rank', async () => {
    const asked = answer({
      '/v2/account/': [200, { puuid: 'u-1', region: 'eu', name: 'Some Name', tag: 'EUW' }],
      '/mmr/': [200, { current: { tier: { id: 19, name: 'Diamond 2' }, rr: 61 }, peak: { tier: { id: 22, name: 'Ascendant 2' } } }],
    });
    const stats = new HenrikStats('key');
    expect(await stats.account('Some Name', 'EUW')).toEqual({ puuid: 'u-1', handle: 'Some Name#EUW', region: 'eu' });
    expect(await stats.rank('u-1', 'eu')).toEqual({ tier: 19, rr: 61, peakTier: 22 });
    expect(asked.mock.calls.map(([url]) => url.replace('https://api.henrikdev.xyz', ''))).toEqual([
      '/valorant/v2/account/Some%20Name/EUW',
      '/valorant/v3/by-puuid/mmr/eu/pc/u-1',
    ]);
    expect(asked.mock.calls[0]![1].headers).toMatchObject({ Authorization: 'key' });
  });

  it('says what went wrong in words people can act on', async () => {
    answer({ account: [404, null], mmr: [404, null] });
    await expect(new HenrikStats('key').account('Nope', 'NA1')).rejects.toThrow("Couldn't find Nope#NA1");
    // Has an account, but never played ranked.
    expect(await new HenrikStats('key').rank('u-1', 'na')).toEqual({ tier: 0, rr: 0, peakTier: 0 });
    answer({ account: [401, null] });
    await expect(new HenrikStats('bad').account('Some', 'NA1')).rejects.toThrow("key isn't valid");
    answer({ account: [503, null] });
    await expect(new HenrikStats('key').account('Some', 'NA1')).rejects.toThrow("isn't answering");
  });
});

describe('discord messages', () => {
  const card = (id: string) => app.players().find((p) => p.id === id);

  it('tells captains what a player plays and who they get along with', () => {
    app.setChoices('p5', { roles: ['Sentinel'], prefer: 'p1', avoid: 'p2' });
    const lobby = app.create('p0', { mode: 'captains' });
    for (const id of ids.slice(1)) app.act(lobby.id, { id, admin: false }, { type: 'join' });
    // Everyone has the same Elo, so the first two are captains and p5 is still there to pick.
    const message = lobbyMessage(app.act(lobby.id, { id: 'p0', admin: false }, { type: 'start' }), card, 'https://example.test');
    const select = message.components[0]!.components[0] as { options: { value: string; description: string }[] };
    expect(select.options.find((o) => o.value === 'p5')!.description).toBe('1000 Elo · Sentinel · prefers Player p1 · avoids Player p2');
  });

  it('stays within Discord limits at every stage', () => {
    const check = () => {
      for (const lobby of app.activeLobbies()) {
        const message = lobbyMessage(lobby, card, 'https://example.test');
        expect(message.components.length).toBeLessThanOrEqual(5);
        for (const row of message.components) {
          expect(row.components.length).toBeGreaterThan(0);
          expect(row.components.length).toBeLessThanOrEqual(5);
          for (const c of row.components) if ('custom_id' in c) expect(parseCustomId(c.custom_id)?.lobbyId).toBe(lobby.id);
        }
        for (const field of message.embeds[0]!.fields ?? []) {
          expect(field.value.length).toBeGreaterThan(0);
          expect(field.value.length).toBeLessThanOrEqual(1024);
        }
      }
    };
    app.on('lobby', check);
    // The biggest pool there is, with records on every map.
    const pool = ['Abyss', 'Ascent', 'Bind', 'Breeze', 'Corrode', 'Fracture', 'Haven', 'Icebox', 'Lotus', 'Pearl', 'Split', 'Summit', 'Sunset'];
    vi.spyOn(app.content, 'pool').mockReturnValue({ maps: pool, source: 'manual' });
    link();
    for (const id of ids) store.saveAgents('valorant', `u-${id}`, 1, { queue: 'ranked', act: null, games: 1, agents: [], maps: pool.map((map, i) => ({ map, games: 20, wins: i })) });
    let veto = '';
    app.on('lobby', (lobby) => {
      if (lobby.status === 'veto' && !veto) veto = JSON.stringify(lobbyMessage(lobby, card, 'https://example.test'));
    });
    for (const settings of [{ mode: 'captains' }, { mode: 'balanced' }, { mode: 'captains', bestOf: 3 }, { mode: 'balanced', bestOf: 5 }] as const) {
      const lobby = app.create('p0', settings);
      for (const id of ids.slice(1)) app.act(lobby.id, { id, admin: false }, { type: 'join' });
      app.act(lobby.id, { id: 'p0', admin: false }, { type: 'start' });
      for (let i = 0; i < 40 && app.lobby(lobby.id).status !== 'live'; i++) {
        const now = app.lobby(lobby.id);
        const turn = turnOf(now);
        const who = { id: turn === null ? 'p0' : now.captains![turn], admin: false };
        if (now.status === 'voting') app.act(now.id, who, { type: 'lock' });
        else if (now.status === 'drafting') app.act(now.id, who, { type: 'pick', playerId: undrafted(now)[0]! });
        else if (now.status === 'veto') app.act(now.id, who, { type: mapStep(now) === 'pick' ? 'pickMap' : 'ban', map: remainingMaps(now)[0]! });
        else app.act(now.id, who, { type: 'side', side: 'attack' });
      }
      const live = app.lobby(lobby.id);
      expect(live.status).toBe('live');
      app.act(lobby.id, { id: live.captains![0], admin: false }, { type: 'report', score: [13, 11] });
      app.act(lobby.id, { id: live.captains![1], admin: false }, { type: 'confirm' });
      expect(resultMessage(store.match(live.matchId!)!, 'https://example.test').embeds[0]!.title).toContain('wins 13-11');
      if (live.settings.bestOf > 1) app.act(lobby.id, { id: 'p0', admin: true }, { type: 'cancel' });
    }
    expect(veto).toContain('**Ascent** 🟦 5% (100) 🟨 5% (100)');
    expect(veto).toContain('**Sunset** 🟦 60% (100) 🟨 60% (100)');
  });
});

it('only sends people back to this site after login', () => {
  expect(safePath('/lobby/abc123')).toBe('/lobby/abc123');
  for (const bad of [undefined, '', 'https://evil.test', '//evil.test', '/\\evil.test', '/a?b=c']) expect(safePath(bad)).toBe('/');
});
