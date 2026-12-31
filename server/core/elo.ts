// Ratings: where a player starts, who is likely to win, and what a game is worth.

export const DEFAULT_ELO = 1000;

const K = 32;
/** The first games move faster, so a wrong starting guess fixes itself quickly. */
const K_NEW = 48;
const NEW_PLAYER_GAMES = 8;
/** A great or terrible game changes the result by at most this share. */
const PERFORMANCE_WEIGHT = 0.35;

/**
 * Starting Elo from a Valorant rank. Tier 3 is Iron 1, 27 is Radiant; each step is
 * worth 40, so Gold 1 starts at 1060 and Immortal 1 at 1540.
 * Peak rank counts a little, for people who haven't played ranked in a while.
 */
export function seedElo(tier: number, peakTier: number): number {
  const current = tier >= 3 ? tier : peakTier >= 3 ? peakTier - 1 : 0;
  if (current < 3) return DEFAULT_ELO;
  const peak = Math.max(peakTier, current);
  const blended = current * 0.7 + peak * 0.3;
  return Math.round(700 + (blended - 3) * 40);
}

export function winChance(eloA: number, eloB: number): number {
  return 1 / (1 + 10 ** ((eloB - eloA) / 400));
}

export function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

export type RatedLine = {
  playerId: string;
  team: 0 | 1;
  elo: number;
  gamesPlayed: number;
  stats: { kills: number; deaths: number; assists: number; acs: number; adr: number; firstKills: number } | null;
};

/** One number for how well someone played. Only ever compared within the same match. */
export function performanceScore(stats: NonNullable<RatedLine['stats']>): number {
  const kd = stats.kills / Math.max(1, stats.deaths);
  return stats.acs + stats.adr * 0.5 + (kd - 1) * 60 + stats.assists * 3 + stats.firstKills * 8;
}

/**
 * How each player did against their own team's average, from -1 to 1.
 * It sums to zero per team, so performance only moves points between teammates.
 */
export function performanceByPlayer(lines: RatedLine[]): Map<string, number> {
  const result = new Map<string, number>();
  if (lines.some((line) => line.stats === null)) {
    for (const line of lines) result.set(line.playerId, 0);
    return result;
  }
  for (const team of [0, 1] as const) {
    const side = lines.filter((line) => line.team === team);
    const scores = side.map((line) => performanceScore(line.stats!));
    const mean = average(scores);
    // The floor stops tiny differences in an even team from counting as big ones.
    const spread = Math.max(90, ...scores.map((score) => Math.abs(score - mean)));
    side.forEach((line, i) => result.set(line.playerId, (scores[i]! - mean) / spread));
  }
  return result;
}

/** Elo change per player. Winners always gain at least 1, losers always lose at least 1. */
export function eloChanges(lines: RatedLine[], winner: 0 | 1 | null): Map<string, number> {
  const avg = ([0, 1] as const).map((team) => average(lines.filter((l) => l.team === team).map((l) => l.elo)));
  const chanceA = winChance(avg[0]!, avg[1]!);
  const performance = performanceByPlayer(lines);
  const changes = new Map<string, number>();

  for (const line of lines) {
    const expected = line.team === 0 ? chanceA : 1 - chanceA;
    const actual = winner === null ? 0.5 : winner === line.team ? 1 : 0;
    const k = line.gamesPlayed < NEW_PLAYER_GAMES ? K_NEW : K;
    const base = k * (actual - expected);
    if (winner === null) {
      changes.set(line.playerId, Math.round(base));
      continue;
    }
    // Playing well makes a win worth more and a loss cost less.
    const bonus = Math.abs(base) * PERFORMANCE_WEIGHT * performance.get(line.playerId)!;
    const change = Math.round(base + bonus);
    changes.set(line.playerId, actual === 1 ? Math.max(1, change) : Math.min(-1, change));
  }
  return changes;
}
