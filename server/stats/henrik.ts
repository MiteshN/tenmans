// HenrikDev's unofficial Valorant API: https://docs.henrikdev.xyz
// Unofficial means it can change or go down, so nothing here is allowed to break a game night.

import type { Act, AgentTally, MapTally, PlayedAgents } from '../../shared/types.ts';
import {
  StatsError,
  type ExternalAccount,
  type ExternalMatch,
  type ExternalPlayer,
  type ExternalRank,
  type Played,
  type StatsProvider,
} from './provider.ts';
import { fightsOf } from '../core/fights.ts';

const BASE = 'https://api.henrikdev.xyz';
const TIMEOUT_MS = 25_000;
const MAX_WAIT_S = 60;
/** Fewer games than this in an act say more about luck than about what someone plays. */
const ENOUGH_GAMES = 5;
const LATEST_GAMES = 50;
/** Maps take longer to add up than agents, so they look further back. Nobody counts for more than this many games on one. */
const MAP_HISTORY_MS = 180 * 24 * 60 * 60_000;
const GAMES_PER_MAP = 20;

class HttpError extends Error {
  status: number;
  constructor(status: number, path: string) {
    super(`HenrikDev answered ${status} for ${path}`);
    this.status = status;
  }
}

type RawPlayer = {
  puuid: string;
  name: string;
  tag: string;
  team_id: string;
  agent: { id: string } | null;
  stats: {
    score: number;
    kills: number;
    deaths: number;
    assists: number;
    headshots: number;
    bodyshots: number;
    legshots: number;
    damage: { dealt: number };
  };
};

export type RawMatch = {
  metadata: {
    match_id: string;
    map: { name: string } | null;
    game_length_in_ms: number;
    started_at: string;
    is_completed: boolean;
    season?: { id: string } | null;
  };
  players: RawPlayer[];
  teams: { team_id: string; rounds: { won: number; lost: number } }[];
  rounds: { id: number; winning_team: string }[];
  kills: { round: number; time_in_round_in_ms: number; killer: { puuid: string }; victim: { puuid: string } }[];
};

export function parseMatch(raw: RawMatch): ExternalMatch | null {
  const won = (team: string) => raw.teams.find((t) => t.team_id === team)?.rounds.won;
  const red = won('Red');
  const blue = won('Blue');
  if (!raw.metadata.is_completed || red === undefined || blue === undefined) return null;
  const rounds = Math.max(1, red + blue);

  const firstKill = new Map<number, { at: number; puuid: string }>();
  for (const kill of raw.kills) {
    const first = firstKill.get(kill.round);
    if (!first || kill.time_in_round_in_ms < first.at) {
      firstKill.set(kill.round, { at: kill.time_in_round_in_ms, puuid: kill.killer.puuid });
    }
  }
  const firstKills = [...firstKill.values()];

  const players = raw.players
    .filter((p) => p.team_id === 'Red' || p.team_id === 'Blue')
    .map((p): ExternalPlayer => {
      const shots = p.stats.headshots + p.stats.bodyshots + p.stats.legshots;
      return {
        puuid: p.puuid,
        handle: `${p.name}#${p.tag}`,
        side: p.team_id as 'Red' | 'Blue',
        agent: p.agent?.id ?? null,
        kills: p.stats.kills,
        deaths: p.stats.deaths,
        assists: p.stats.assists,
        acs: Math.round(p.stats.score / rounds),
        adr: Math.round(p.stats.damage.dealt / rounds),
        hs: shots === 0 ? 0 : p.stats.headshots / shots,
        firstKills: firstKills.filter((first) => first.puuid === p.puuid).length,
      };
    });
  const startedAt = Date.parse(raw.metadata.started_at);
  return {
    id: raw.metadata.match_id,
    map: raw.metadata.map?.name ?? null,
    startedAt,
    endedAt: startedAt + raw.metadata.game_length_in_ms,
    score: { Red: red, Blue: blue },
    players,
    fights: fightsOf(
      new Map(players.map((p) => [p.puuid, p.side])),
      raw.kills.map((kill) => ({ round: kill.round, at: kill.time_in_round_in_ms, killer: kill.killer.puuid, victim: kill.victim.puuid })),
      new Map(raw.rounds.map((round) => [round.id, round.winning_team])),
    ),
  };
}

export type StoredMatch = {
  meta: { id: string; map: { name: string } | null; started_at: string; season: { id: string } | null };
  stats: { team: string; character: { id: string } | null; score: number; kills: number; deaths: number };
  teams: { red: number | null; blue: number | null };
};

/** One of someone's games, however we came by it. */
export type PlayedGame = { id: string; at: number; act: string | null; map: string | null; agent: string; rounds: number; won: boolean; score: number; kills: number; deaths: number };

export function parseStored({ meta, stats, teams }: StoredMatch): PlayedGame | null {
  if (!stats.character || teams.red === null || teams.blue === null) return null;
  const [own, other] = stats.team.toLowerCase() === 'red' ? [teams.red, teams.blue] : [teams.blue, teams.red];
  return {
    id: meta.id, at: Date.parse(meta.started_at), act: meta.season?.id ?? null, map: meta.map?.name ?? null, agent: stats.character.id,
    rounds: own + other, won: own > other, score: stats.score, kills: stats.kills, deaths: stats.deaths,
  };
}

function parseOwn(raw: RawMatch, puuid: string): PlayedGame | null {
  const match = parseMatch(raw);
  const line = match?.players.find((p) => p.puuid === puuid);
  if (!match || !line?.agent) return null;
  const { Red, Blue } = match.score;
  return {
    id: match.id, at: match.startedAt, act: raw.metadata.season?.id ?? null, map: match.map, agent: line.agent,
    rounds: Red + Blue, won: line.side === 'Red' ? Red > Blue : Blue > Red, score: line.acs * (Red + Blue), kills: line.kills, deaths: line.deaths,
  };
}

/** Games per agent this act, or over their latest games if they've barely played it. */
export function tallyAgents(games: PlayedGame[], act: Act | null, queue: PlayedAgents['queue']): PlayedAgents | null {
  const unique = [...new Map(games.map((game) => [game.id, game])).values()].sort((a, b) => b.at - a.at);
  const thisAct = unique.filter((game) => act !== null && game.act === act.id);
  const enough = thisAct.length >= ENOUGH_GAMES;
  const counted = enough ? thisAct : unique.slice(0, LATEST_GAMES);
  if (counted.length === 0) return null;
  const totals = new Map<string, { games: number; wins: number; rounds: number; score: number; kills: number; deaths: number }>();
  for (const game of counted) {
    const sum = totals.get(game.agent) ?? { games: 0, wins: 0, rounds: 0, score: 0, kills: 0, deaths: 0 };
    sum.games++;
    if (game.won) sum.wins++;
    sum.rounds += game.rounds;
    sum.score += game.score;
    sum.kills += game.kills;
    sum.deaths += game.deaths;
    totals.set(game.agent, sum);
  }
  return {
    queue,
    act: enough ? act!.name : null,
    games: counted.length,
    agents: [...totals]
      .map(([agent, sum]): AgentTally => ({
        agent, games: sum.games, wins: sum.wins, acs: Math.round(sum.score / Math.max(1, sum.rounds)), kd: sum.kills / Math.max(1, sum.deaths),
      }))
      // Equal games: the one that wins more, then the one that scores more.
      .sort((a, b) => b.games - a.games || b.wins - a.wins || b.acs! - a.acs!),
  };
}

/** Wins per map over the last months. */
export function tallyMaps(games: PlayedGame[], now: number): MapTally[] {
  const unique = [...new Map(games.map((game) => [game.id, game])).values()].sort((a, b) => b.at - a.at);
  const totals = new Map<string, MapTally>();
  for (const { map, at, won } of unique) {
    if (!map || at < now - MAP_HISTORY_MS) continue;
    const sum = totals.get(map) ?? { map, games: 0, wins: 0 };
    if (sum.games < GAMES_PER_MAP) totals.set(map, { map, games: sum.games + 1, wins: sum.wins + Number(won) });
  }
  return [...totals.values()];
}

export class HenrikStats implements StatsProvider {
  readonly enabled = true;
  private key: string;
  /** Requests run one at a time, so a burst of joins can't use up the rate limit. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(key: string) {
    this.key = key;
  }

  async account(name: string, tag: string): Promise<ExternalAccount> {
    const path = `/valorant/v2/account/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`;
    const data = await this.get(path).catch((error) => {
      if (error instanceof HttpError && error.status === 404) {
        throw new StatsError(`Couldn't find ${name}#${tag}. Check the spelling, and make sure the account has played a recent game.`);
      }
      throw friendly(error);
    });
    return { puuid: data.puuid, handle: `${data.name}#${data.tag}`, region: data.region };
  }

  async rank(puuid: string, region: string): Promise<ExternalRank> {
    try {
      const data = await this.get(`/valorant/v3/by-puuid/mmr/${region}/pc/${puuid}`);
      return { tier: data.current?.tier?.id ?? 0, rr: data.current?.rr ?? 0, peakTier: data.peak?.tier?.id ?? 0 };
    } catch (error) {
      // Never played ranked.
      if (error instanceof HttpError && error.status === 404) return { tier: 0, rr: 0, peakTier: 0 };
      throw friendly(error);
    }
  }

  async agents(puuid: string, region: string, act: Act | null): Promise<Played | null> {
    const none = (error: unknown) => {
      if (error instanceof HttpError && error.status === 404) return [];
      throw error;
    };
    for (const [mode, queue] of [['competitive', 'ranked'], ['unrated', 'unrated']] as const) {
      // Their whole history in one light request, though it can miss games nobody has looked up yet.
      const stored: StoredMatch[] = await this.get(`/valorant/v1/by-puuid/stored-matches/${region}/${puuid}?mode=${mode}&size=500`).catch(none);
      let games = stored.map(parseStored).filter((game) => game !== null);
      if (games.filter((game) => game.act === act?.id).length < ENOUGH_GAMES) {
        const latest: RawMatch[] = await this.get(`/valorant/v4/by-puuid/matches/${region}/pc/${puuid}?mode=${mode}&size=5`).catch(none);
        games = [...games, ...latest.map((raw) => parseOwn(raw, puuid)).filter((game) => game !== null)];
      }
      const tally = tallyAgents(games, act, queue);
      if (tally) return { ...tally, maps: tallyMaps(games, Date.now()) };
    }
    return null;
  }

  async customGames(puuid: string, region: string): Promise<ExternalMatch[]> {
    const path = `/valorant/v4/by-puuid/matches/${region}/pc/${puuid}`;
    const data: RawMatch[] = await this.get(`${path}?mode=custom&size=3`).catch((error) => {
      // If the custom filter is ever renamed, look through everything instead.
      if (error instanceof HttpError && error.status === 400) return this.get(`${path}?size=5`);
      throw error;
    });
    return data.map(parseMatch).filter((match) => match !== null);
  }

  async match(id: string, region: string): Promise<ExternalMatch | null> {
    const raw: RawMatch | null = await this.get(`/valorant/v4/match/${region}/${id}`).catch((error) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    });
    return raw && parseMatch(raw);
  }

  async mapPool(): Promise<string[] | null> {
    const queues: { mode_id: string; mode: string; maps: { enabled: boolean; map: { name: string } }[] }[] =
      await this.get('/valorant/v1/queue-status/na');
    const ranked = queues.find((queue) => queue.mode_id === 'competitive' || queue.mode.toLowerCase() === 'competitive');
    const maps = ranked?.maps.filter((entry) => entry.enabled).map((entry) => entry.map.name) ?? [];
    return maps.length > 0 ? maps : null;
  }

  private get(path: string): Promise<any> {
    const result = this.queue.then(() => this.request(path, true));
    this.queue = result.catch(() => {});
    return result;
  }

  private async request(path: string, retry: boolean): Promise<any> {
    const response = await fetch(BASE + path, {
      headers: { Authorization: this.key, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 429 && retry) {
      const wait = Number(response.headers.get('retry-after') ?? response.headers.get('x-ratelimit-reset') ?? 30);
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, Math.min(MAX_WAIT_S, Math.max(1, wait || 30)) * 1000));
      return this.request(path, false);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, path.split('?')[0]!);
    }
    return ((await response.json()) as { data: unknown }).data;
  }
}

function friendly(error: unknown): Error {
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
    return new StatsError("The stats API key isn't valid. An admin needs to check it.");
  }
  return new StatsError("The Valorant stats service isn't answering right now. Try again in a minute.");
}
