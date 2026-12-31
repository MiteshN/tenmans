// SQLite storage. Every match keeps enough to rebuild the whole ladder from scratch,
// so voiding or correcting an old game always gives the right ratings.

import { DatabaseSync } from 'node:sqlite';
import type {
  BestOf,
  GameId,
  LadderRow,
  Lobby,
  MatchLine,
  MatchSeries,
  MatchSummary,
  PlayedAgents,
  PlayerCard,
  Role,
  TeamIndex,
} from '../shared/types.ts';
import { average, DEFAULT_ELO, eloChanges, winChance } from './core/elo.ts';
import { seriesScore } from './core/lobby.ts';

const SCHEMA = `
CREATE TABLE players (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT,
  roles TEXT NOT NULL DEFAULT '[]',
  agent TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE accounts (
  player_id TEXT NOT NULL REFERENCES players(id),
  game TEXT NOT NULL,
  external_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  region TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 0,
  tier_name TEXT NOT NULL DEFAULT 'Unranked',
  rr INTEGER NOT NULL DEFAULT 0,
  peak_tier INTEGER NOT NULL DEFAULT 0,
  peak_tier_name TEXT NOT NULL DEFAULT 'Unranked',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (player_id, game),
  UNIQUE (game, external_id)
);
CREATE TABLE ratings (
  player_id TEXT NOT NULL REFERENCES players(id),
  game TEXT NOT NULL,
  seed INTEGER NOT NULL,
  elo INTEGER NOT NULL,
  peak INTEGER NOT NULL,
  games INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (player_id, game)
);
CREATE TABLE lobbies (
  id TEXT PRIMARY KEY,
  active INTEGER NOT NULL,
  state TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game TEXT NOT NULL,
  status TEXT NOT NULL,
  map TEXT,
  score_a INTEGER,
  score_b INTEGER,
  win_chance REAL NOT NULL DEFAULT 0.5,
  external_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (game, external_id)
);
CREATE TABLE match_players (
  match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES players(id),
  team INTEGER NOT NULL,
  captain INTEGER NOT NULL DEFAULT 0,
  slot INTEGER NOT NULL,
  elo_before INTEGER NOT NULL DEFAULT 0,
  elo_delta INTEGER NOT NULL DEFAULT 0,
  agent TEXT,
  kills INTEGER, deaths INTEGER, assists INTEGER,
  acs REAL, adr REAL, hs REAL, first_kills INTEGER,
  PRIMARY KEY (match_id, player_id)
);
CREATE INDEX match_players_by_player ON match_players(player_id);
CREATE INDEX matches_by_end ON matches(status, ended_at);
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  expires_at INTEGER NOT NULL
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Changes since the first version, in order. Each one runs once. */
const MIGRATIONS = [
  // Series. A match points at the first map of its series. Lobbies from before this don't fit the new rules.
  `ALTER TABLE matches ADD COLUMN series_id INTEGER;
   ALTER TABLE matches ADD COLUMN best_of INTEGER NOT NULL DEFAULT 1;
   CREATE INDEX matches_by_series ON matches(series_id) WHERE series_id IS NOT NULL;
   UPDATE lobbies SET active = 0;
   DELETE FROM matches WHERE status = 'live';`,
  // Who people like to play with, and what they play in Valorant itself.
  `ALTER TABLE players ADD COLUMN prefer_id TEXT REFERENCES players(id);
   ALTER TABLE players ADD COLUMN avoid_id TEXT REFERENCES players(id);
   ALTER TABLE accounts ADD COLUMN played TEXT;
   ALTER TABLE accounts ADD COLUMN played_at INTEGER NOT NULL DEFAULT 0;`,
];

/** What people set about themselves. */
export type Choices = { roles: Role[]; agent: string | null; prefer: string | null; avoid: string | null };
export type PlayerRow = { id: string; name: string; avatar: string | null } & Choices;

export type AccountRow = {
  playerId: string;
  puuid: string;
  handle: string;
  region: string;
  tier: number;
  tierName: string;
  rr: number;
  peakTier: number;
  peakTierName: string;
  updatedAt: number;
};

export type LineStats = {
  agent: string | null;
  kills: number;
  deaths: number;
  assists: number;
  acs: number;
  adr: number;
  hs: number;
  firstKills: number;
};

type Row = Record<string, any>;

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    const { user_version: version } = this.get('PRAGMA user_version')!;
    const steps = [SCHEMA, ...MIGRATIONS];
    for (let v = version; v < steps.length; v++) this.transaction(() => this.db.exec(`${steps[v]} PRAGMA user_version = ${v + 1};`));
  }

  close() {
    this.db.close();
  }

  private all(sql: string, ...params: any[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private get(sql: string, ...params: any[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private run(sql: string, ...params: any[]) {
    return this.db.prepare(sql).run(...params);
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- Settings -----------------------------------------------------------

  setting<T>(key: string): T | null {
    const row = this.get('SELECT value FROM settings WHERE key = ?', key);
    return row ? (JSON.parse(row.value) as T) : null;
  }

  setSetting(key: string, value: unknown) {
    this.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  // ---- Players ------------------------------------------------------------

  /** Creates the player, or refreshes their Discord name and avatar. True if anything changed. */
  savePlayer(id: string, name: string, avatar: string | null, now = Date.now()): boolean {
    const old = this.get('SELECT name, avatar FROM players WHERE id = ?', id);
    if (old && old.name === name && old.avatar === avatar) return false;
    this.run(
      `INSERT INTO players (id, name, avatar, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar`,
      id, name, avatar, now,
    );
    return true;
  }

  player(id: string): PlayerRow | null {
    const row = this.get('SELECT * FROM players WHERE id = ?', id);
    return row
      ? { id: row.id, name: row.name, avatar: row.avatar, roles: JSON.parse(row.roles), agent: row.agent, prefer: row.prefer_id, avoid: row.avoid_id }
      : null;
  }

  setChoices(id: string, { roles, agent, prefer, avoid }: Choices) {
    this.run('UPDATE players SET roles = ?, agent = ?, prefer_id = ?, avoid_id = ? WHERE id = ?', JSON.stringify(roles), agent, prefer, avoid, id);
  }

  rating(id: string, game: GameId): { elo: number; games: number; seed: number; peak: number } {
    const row = this.get('SELECT elo, games, seed, peak FROM ratings WHERE player_id = ? AND game = ?', id, game);
    return row
      ? { elo: row.elo, games: row.games, seed: row.seed, peak: row.peak }
      : { elo: DEFAULT_ELO, games: 0, seed: DEFAULT_ELO, peak: DEFAULT_ELO };
  }

  /** Sets where a player's Elo starts, then replays the ladder from there. */
  setSeed(id: string, game: GameId, seed: number) {
    this.transaction(() => {
      this.run(
        `INSERT INTO ratings (player_id, game, seed, elo, peak) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(player_id, game) DO UPDATE SET seed = excluded.seed`,
        id, game, seed, seed, seed,
      );
      this.rebuildLadder(game);
    });
  }

  /** Everything about a player except their position, which needs to know each agent's role. */
  cards(game: GameId, voice: Set<string>): Omit<PlayerCard, 'position'>[] {
    const form = new Map<string, boolean[]>();
    const recent = this.all(
      `SELECT player_id, won FROM (
         SELECT mp.player_id, m.ended_at, m.id,
                (m.score_a > m.score_b) = (mp.team = 0) AS won,
                row_number() OVER (PARTITION BY mp.player_id ORDER BY m.ended_at DESC, m.id DESC) AS n
         FROM match_players mp JOIN matches m ON m.id = mp.match_id
         WHERE m.status = 'done' AND m.game = ?
       ) WHERE n <= 5 ORDER BY ended_at, id`,
      game,
    );
    for (const row of recent) form.set(row.player_id, [...(form.get(row.player_id) ?? []), row.won === 1]);

    const customAgents = new Map<string, PlayerCard['customAgents']>();
    const agents = this.all(
      `SELECT player_id, agent, count(*) AS n FROM match_players mp JOIN matches m ON m.id = mp.match_id
       WHERE m.status = 'done' AND m.game = ? AND agent IS NOT NULL GROUP BY player_id, agent ORDER BY n DESC, max(m.ended_at) DESC`,
      game,
    );
    for (const row of agents) customAgents.set(row.player_id, [...(customAgents.get(row.player_id) ?? []), { agent: row.agent, games: row.n }]);

    return this.all(
      `SELECT p.*, r.elo, r.games, r.wins, r.losses, r.streak,
              a.handle, a.region, a.tier, a.tier_name, a.rr, a.peak_tier, a.peak_tier_name, a.updated_at, a.played,
              s.acs, s.kd
       FROM players p
       LEFT JOIN ratings r ON r.player_id = p.id AND r.game = ?1
       LEFT JOIN accounts a ON a.player_id = p.id AND a.game = ?1
       LEFT JOIN (
         SELECT player_id, avg(acs) AS acs, sum(kills) * 1.0 / max(1, sum(deaths)) AS kd
         FROM match_players mp JOIN matches m ON m.id = mp.match_id
         WHERE m.status = 'done' AND m.game = ?1 AND acs IS NOT NULL GROUP BY player_id
       ) s ON s.player_id = p.id
       ORDER BY coalesce(r.elo, ${DEFAULT_ELO}) DESC, p.name`,
      game,
    ).map((row) => {
      const played: PlayedAgents | null = row.played ? JSON.parse(row.played) : null;
      const custom = customAgents.get(row.id) ?? [];
      return {
        id: row.id,
        name: row.name,
        avatar: row.avatar,
        elo: row.elo ?? DEFAULT_ELO,
        games: row.games ?? 0,
        wins: row.wins ?? 0,
        losses: row.losses ?? 0,
        streak: row.streak ?? 0,
        form: form.get(row.id) ?? [],
        acs: row.acs,
        kd: row.kd,
        roles: JSON.parse(row.roles),
        played,
        customAgents: custom,
        prefer: row.prefer_id,
        avoid: row.avoid_id,
        agent: row.agent ?? played?.agents[0]?.agent ?? custom[0]?.agent ?? null,
        agentChosen: row.agent !== null,
        riot: row.handle
          ? {
              handle: row.handle,
              region: row.region,
              tier: row.tier,
              tierName: row.tier_name,
              rr: row.rr,
              peakTier: row.peak_tier,
              peakTierName: row.peak_tier_name,
              updatedAt: row.updated_at,
            }
          : null,
        inVoice: voice.has(row.id),
      };
    });
  }

  // ---- Riot accounts ------------------------------------------------------

  saveAccount(game: GameId, a: AccountRow) {
    this.run(
      `INSERT INTO accounts (player_id, game, external_id, handle, region, tier, tier_name, rr, peak_tier, peak_tier_name, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_id, game) DO UPDATE SET
         played = CASE WHEN external_id = excluded.external_id THEN played END,
         played_at = CASE WHEN external_id = excluded.external_id THEN played_at ELSE 0 END,
         external_id = excluded.external_id, handle = excluded.handle,
         region = excluded.region, tier = excluded.tier, tier_name = excluded.tier_name, rr = excluded.rr,
         peak_tier = excluded.peak_tier, peak_tier_name = excluded.peak_tier_name, updated_at = excluded.updated_at`,
      a.playerId, game, a.puuid, a.handle, a.region, a.tier, a.tierName, a.rr, a.peakTier, a.peakTierName, a.updatedAt,
    );
  }

  removeAccount(playerId: string, game: GameId) {
    this.run('DELETE FROM accounts WHERE player_id = ? AND game = ?', playerId, game);
  }

  /** Whoever's agents were looked up longest ago, if that was before `before`. New accounts come first. */
  oldestAgents(game: GameId, before: number): { playerId: string; puuid: string; region: string } | null {
    const row = this.get('SELECT player_id, external_id, region FROM accounts WHERE game = ? AND played_at < ? ORDER BY played_at LIMIT 1', game, before);
    return row ? { playerId: row.player_id, puuid: row.external_id, region: row.region } : null;
  }

  /** Leave `played` out to only note that it was tried. The account id guards against someone relinking meanwhile. */
  saveAgents(game: GameId, puuid: string, at: number, played?: PlayedAgents | null) {
    this.run('UPDATE accounts SET played_at = ? WHERE game = ? AND external_id = ?', at, game, puuid);
    if (played !== undefined) this.run('UPDATE accounts SET played = ? WHERE game = ? AND external_id = ?', played && JSON.stringify(played), game, puuid);
  }

  accounts(game: GameId): AccountRow[] {
    return this.all('SELECT * FROM accounts WHERE game = ? ORDER BY updated_at', game).map((row) => ({
      playerId: row.player_id,
      puuid: row.external_id,
      handle: row.handle,
      region: row.region,
      tier: row.tier,
      tierName: row.tier_name,
      rr: row.rr,
      peakTier: row.peak_tier,
      peakTierName: row.peak_tier_name,
      updatedAt: row.updated_at,
    }));
  }

  // ---- Lobbies ------------------------------------------------------------

  saveLobby(lobby: Lobby, active: boolean) {
    this.run(
      `INSERT INTO lobbies (id, active, state, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET active = excluded.active, state = excluded.state, updated_at = excluded.updated_at`,
      lobby.id, active ? 1 : 0, JSON.stringify(lobby), Date.now(),
    );
  }

  activeLobbies(): Lobby[] {
    return this.all('SELECT state FROM lobbies WHERE active = 1 ORDER BY updated_at').map((row) => JSON.parse(row.state));
  }

  lobbyMessage(id: string): { channelId: string; messageId: string } | null {
    const row = this.get('SELECT channel_id, message_id FROM lobbies WHERE id = ? AND message_id IS NOT NULL', id);
    return row ? { channelId: row.channel_id, messageId: row.message_id } : null;
  }

  /** Where the lobby for this match was posted, so the result can go to the same channel. */
  lobbyMessageForMatch(matchId: number): { channelId: string; messageId: string } | null {
    const row = this.get(
      `SELECT lobbies.id AS id FROM lobbies, json_each(lobbies.state, '$.maps') AS played
       WHERE json_extract(played.value, '$.matchId') = ? ORDER BY updated_at DESC LIMIT 1`,
      matchId,
    );
    return row ? this.lobbyMessage(row.id) : null;
  }

  setLobbyMessage(id: string, channelId: string, messageId: string) {
    this.run('UPDATE lobbies SET channel_id = ?, message_id = ? WHERE id = ?', channelId, messageId, id);
  }

  // ---- Matches ------------------------------------------------------------

  startMatch(lobby: Lobby, now: number): number {
    return this.transaction(() => {
      const elo = (id: string) => this.rating(id, lobby.game).elo;
      const [a, b] = lobby.teams.map((team) => average(team.map(elo))) as [number, number];
      const inserted = this.run(
        "INSERT INTO matches (game, status, map, win_chance, started_at, best_of) VALUES (?, 'live', ?, ?, ?, ?)",
        lobby.game, lobby.map, winChance(a, b), now, lobby.settings.bestOf,
      );
      const id = Number(inserted.lastInsertRowid);
      if (lobby.settings.bestOf > 1) this.run('UPDATE matches SET series_id = ? WHERE id = ?', lobby.maps[0]?.matchId ?? id, id);
      lobby.teams.forEach((team, t) =>
        team.forEach((playerId, slot) =>
          this.run(
            'INSERT INTO match_players (match_id, player_id, team, captain, slot, elo_before) VALUES (?, ?, ?, ?, ?, ?)',
            id, playerId, t, lobby.captains?.[t] === playerId ? 1 : 0, slot, elo(playerId),
          ),
        ),
      );
      return id;
    });
  }

  /** Removes a game that never finished. Finished games are voided instead. */
  dropLiveMatch(id: number) {
    this.run("DELETE FROM matches WHERE id = ? AND status = 'live'", id);
  }

  finishMatch(id: number, score: [number, number], endedAt: number) {
    this.transaction(() => {
      this.run(
        "UPDATE matches SET status = 'done', score_a = ?, score_b = ?, ended_at = coalesce(ended_at, ?) WHERE id = ?",
        score[0], score[1], endedAt, id,
      );
      this.rebuildLadder(this.match(id)!.game);
    });
  }

  attachScoreboard(id: number, external: { id: string; map: string | null }, lines: Map<string, LineStats>) {
    this.transaction(() => {
      this.run('UPDATE matches SET external_id = ?, map = coalesce(?, map) WHERE id = ?', external.id, external.map, id);
      for (const [playerId, s] of lines) {
        this.run(
          `UPDATE match_players SET agent = ?, kills = ?, deaths = ?, assists = ?, acs = ?, adr = ?, hs = ?, first_kills = ?
           WHERE match_id = ? AND player_id = ?`,
          s.agent, s.kills, s.deaths, s.assists, s.acs, s.adr, s.hs, s.firstKills, id, playerId,
        );
      }
      const match = this.match(id)!;
      if (match.status === 'done') this.rebuildLadder(match.game);
    });
  }

  setVoid(id: number, isVoid: boolean) {
    this.transaction(() => {
      this.run("UPDATE matches SET status = ? WHERE id = ? AND status IN ('done', 'void')", isVoid ? 'void' : 'done', id);
      const match = this.match(id);
      if (match) this.rebuildLadder(match.game);
    });
  }

  hasExternalMatch(game: GameId, externalId: string): boolean {
    return this.get('SELECT 1 FROM matches WHERE game = ? AND external_id = ?', game, externalId) !== undefined;
  }

  private series(ids: number[]): Map<number, MatchSeries> {
    const found = new Map<number, MatchSeries>();
    if (ids.length === 0) return found;
    const unique = [...new Set(ids)];
    for (const row of this.all(`SELECT * FROM matches WHERE series_id IN (${unique.map(() => '?').join()}) ORDER BY id`, ...unique)) {
      const entry: MatchSeries = found.get(row.series_id) ?? { id: row.series_id, bestOf: row.best_of as BestOf, startedAt: row.started_at, wins: [0, 0], maps: [] };
      entry.maps.push({ matchId: row.id, map: row.map, score: row.score_a === null ? null : [row.score_a, row.score_b], status: row.status });
      found.set(row.series_id, entry);
    }
    for (const entry of found.values()) entry.wins = seriesScore(entry.maps.filter((map) => map.status === 'done'));
    return found;
  }

  private summaries(rows: Row[]): MatchSummary[] {
    if (rows.length === 0) return [];
    const lines = new Map<number, MatchLine[]>();
    const players = this.all(
      `SELECT mp.*, p.name, p.avatar FROM match_players mp JOIN players p ON p.id = mp.player_id
       WHERE match_id IN (${rows.map(() => '?').join()}) ORDER BY team, coalesce(acs, 0) DESC, slot`,
      ...rows.map((r) => r.id),
    );
    for (const row of players) {
      const list = lines.get(row.match_id) ?? [];
      list.push({
        playerId: row.player_id,
        name: row.name,
        avatar: row.avatar,
        team: row.team as TeamIndex,
        captain: row.captain === 1,
        eloBefore: row.elo_before,
        eloDelta: row.elo_delta,
        agent: row.agent,
        kills: row.kills,
        deaths: row.deaths,
        assists: row.assists,
        acs: row.acs,
        adr: row.adr,
        hs: row.hs,
        firstKills: row.first_kills,
      });
      lines.set(row.match_id, list);
    }
    const series = this.series(rows.filter((row) => row.series_id !== null).map((row) => row.series_id));
    return rows.map((row) => {
      const matchLines = lines.get(row.id) ?? [];
      const name = (team: TeamIndex) => matchLines.find((l) => l.team === team && l.captain)?.name ?? `Team ${team + 1}`;
      return {
        id: row.id,
        game: row.game,
        status: row.status,
        map: row.map,
        score: row.score_a === null ? null : [row.score_a, row.score_b],
        teamNames: [name(0), name(1)],
        winChance: row.win_chance,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        hasScoreboard: matchLines.some((l) => l.acs !== null),
        series: series.get(row.series_id) ?? null,
        lines: matchLines,
      };
    });
  }

  match(id: number): MatchSummary | null {
    const row = this.get('SELECT * FROM matches WHERE id = ?', id);
    return row ? this.summaries([row])[0]! : null;
  }

  /** Newest first. `before` is an end time, for loading more. */
  matches(options: { game: GameId; playerId?: string; before?: number; limit: number; includeVoid?: boolean }): MatchSummary[] {
    const where = [options.includeVoid ? "m.status IN ('done', 'void')" : "m.status = 'done'", 'm.game = ?'];
    const params: any[] = [options.game];
    if (options.before) {
      where.push('m.ended_at < ?');
      params.push(options.before);
    }
    if (options.playerId) {
      where.push('m.id IN (SELECT match_id FROM match_players WHERE player_id = ?)');
      params.push(options.playerId);
    }
    const sql = `SELECT m.* FROM matches m WHERE ${where.join(' AND ')} ORDER BY m.ended_at DESC, m.id DESC LIMIT ?`;
    return this.summaries(this.all(sql, ...params, options.limit));
  }

  /** Live games, plus recent ones still missing their scoreboard. */
  matchesToCheck(game: GameId, since: number): MatchSummary[] {
    return this.summaries(
      this.all(
        "SELECT * FROM matches WHERE game = ? AND external_id IS NULL AND (status = 'live' OR (status = 'done' AND started_at > ?))",
        game, since,
      ),
    );
  }

  lastMap(game: GameId): string | null {
    return this.get("SELECT map FROM matches WHERE game = ? AND status = 'done' ORDER BY ended_at DESC LIMIT 1", game)?.map ?? null;
  }

  // ---- Ladder -------------------------------------------------------------

  /** Standings for a period. `gained` is the Elo won or lost inside it. */
  ladder(game: GameId, from: number, to: number): LadderRow[] {
    return this.all(
      `SELECT mp.player_id, count(*) AS games, sum(mp.elo_delta) AS gained,
              sum((m.score_a > m.score_b) = (mp.team = 0)) AS wins,
              avg(mp.acs) AS acs, avg(mp.adr) AS adr, avg(mp.hs) AS hs,
              sum(mp.kills) * 1.0 / max(1, sum(mp.deaths)) AS kd
       FROM match_players mp JOIN matches m ON m.id = mp.match_id
       WHERE m.game = ? AND m.status = 'done' AND m.ended_at >= ? AND m.ended_at < ?
       GROUP BY mp.player_id`,
      game, from, to,
    ).map((row) => ({
      playerId: row.player_id,
      elo: this.rating(row.player_id, game).elo,
      gained: row.gained,
      games: row.games,
      wins: row.wins,
      losses: row.games - row.wins,
      acs: row.acs,
      adr: row.adr,
      hs: row.hs,
      kd: row.kd,
    }));
  }

  /** Replays every finished game in order. A few hundred games take milliseconds. */
  rebuildLadder(game: GameId) {
    type Rating = { elo: number; peak: number; games: number; wins: number; losses: number; streak: number };
    const fresh = (seed: number): Rating => ({ elo: seed, peak: seed, games: 0, wins: 0, losses: 0, streak: 0 });
    const ratings = new Map<string, Rating>();
    for (const row of this.all('SELECT player_id, seed FROM ratings WHERE game = ?', game)) ratings.set(row.player_id, fresh(row.seed));

    const lines = new Map<number, Row[]>();
    const played = this.all(
      `SELECT mp.* FROM match_players mp JOIN matches m ON m.id = mp.match_id
       WHERE m.game = ? AND m.status = 'done' ORDER BY mp.team, mp.slot`,
      game,
    );
    for (const row of played) {
      const list = lines.get(row.match_id);
      if (list) list.push(row);
      else lines.set(row.match_id, [row]);
    }
    const update = this.db.prepare('UPDATE match_players SET elo_before = ?, elo_delta = ? WHERE match_id = ? AND player_id = ?');

    for (const match of this.all("SELECT id, score_a, score_b FROM matches WHERE game = ? AND status = 'done' ORDER BY ended_at, id", game)) {
      const winner = match.score_a === match.score_b ? null : match.score_a > match.score_b ? 0 : 1;
      const rated = (lines.get(match.id) ?? []).map((row) => {
        const rating = ratings.get(row.player_id) ?? fresh(DEFAULT_ELO);
        ratings.set(row.player_id, rating);
        return {
          playerId: row.player_id as string,
          team: row.team as TeamIndex,
          elo: rating.elo,
          gamesPlayed: rating.games,
          stats:
            row.acs === null
              ? null
              : { kills: row.kills, deaths: row.deaths, assists: row.assists, acs: row.acs, adr: row.adr, firstKills: row.first_kills },
        };
      });
      const changes = eloChanges(rated, winner);
      for (const line of rated) {
        const rating = ratings.get(line.playerId)!;
        const change = changes.get(line.playerId)!;
        update.run(rating.elo, change, match.id, line.playerId);
        rating.elo += change;
        rating.peak = Math.max(rating.peak, rating.elo);
        rating.games++;
        if (winner === null) continue;
        const won = winner === line.team;
        if (won) rating.wins++;
        else rating.losses++;
        rating.streak = won ? Math.max(1, rating.streak + 1) : Math.min(-1, rating.streak - 1);
      }
    }

    const save = this.db.prepare(
      `INSERT INTO ratings (player_id, game, seed, elo, peak, games, wins, losses, streak) VALUES (?, ?, ${DEFAULT_ELO}, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_id, game) DO UPDATE SET elo = excluded.elo, peak = excluded.peak, games = excluded.games,
         wins = excluded.wins, losses = excluded.losses, streak = excluded.streak`,
    );
    for (const [id, r] of ratings) save.run(id, game, r.elo, r.peak, r.games, r.wins, r.losses, r.streak);
  }

  // ---- Sessions -----------------------------------------------------------

  createSession(token: string, playerId: string, expiresAt: number) {
    this.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    this.run('INSERT INTO sessions VALUES (?, ?, ?)', token, playerId, expiresAt);
  }

  sessionPlayer(token: string): string | null {
    return this.get('SELECT player_id FROM sessions WHERE token = ? AND expires_at > ?', token, Date.now())?.player_id ?? null;
  }

  deleteSession(token: string) {
    this.run('DELETE FROM sessions WHERE token = ?', token);
  }
}
