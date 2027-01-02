// Ratings: where a player starts, who is likely to win, and what a game is worth.

import type { Role } from '../../shared/types.ts';

export const DEFAULT_ELO = 1000;

/** An even game is worth half of this. */
const K = 24;
/** The first games move faster, so a wrong starting guess fixes itself quickly. */
const NEW_PLAYER_GAMES = 8;
const NEW_PLAYER_SPEED = 1.5;

// What's expected of someone, measured on public ranked games in January 2027
// (10 people over 6,506 games, and all ten players in 93 games, Platinum to Radiant).
/** Combat score an average player gets on each role, against the average of all four. */
export const ROLE_ACS: Record<Role, number> = { Duelist: 13, Controller: 9, Sentinel: -3, Initiator: -19 };
/** Combat score that comes with every point of Elo: about 7.6 for a rank step of 40. */
export const ACS_PER_ELO = 0.19;
/** Elo for every point of combat score above or below that, and the most one game can count. */
const PLAY_PER_ACS = 0.15;
const PLAY_MOST = 12;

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
  /** The role of the agent they played, if it's known. */
  role: Role | null;
  /** Combat score per round, if there's a scoreboard. */
  acs: number | null;
};

/**
 * Elo each player gains or loses for how they played, before the result counts.
 * It compares them with what their Elo and role predict, not with the top of the scoreboard,
 * so a rating settles where someone plays as expected instead of climbing forever.
 * Only the difference with their own team counts: the whole team scores more in a win.
 */
export function playPoints(lines: RatedLine[]): Map<string, number> {
  const points = new Map(lines.map((line) => [line.playerId, 0]));
  if (lines.some((line) => line.acs === null)) return points;
  for (const team of [0, 1] as const) {
    const side = lines.filter((line) => line.team === team);
    const above = side.map((line) => line.acs! - line.elo * ACS_PER_ELO - (line.role ? ROLE_ACS[line.role] : 0));
    const mean = average(above);
    side.forEach((line, i) => points.set(line.playerId, Math.max(-PLAY_MOST, Math.min(PLAY_MOST, (above[i]! - mean) * PLAY_PER_ACS))));
  }
  return points;
}

/** Elo change per player. Winners always gain at least 1, losers always lose at least 1. */
export function eloChanges(lines: RatedLine[], winner: 0 | 1 | null): Map<string, number> {
  const [a, b] = ([0, 1] as const).map((team) => average(lines.filter((l) => l.team === team).map((l) => l.elo))) as [number, number];
  const chanceA = winChance(a, b);
  const play = playPoints(lines);
  const changes = new Map<string, number>();

  for (const line of lines) {
    const expected = line.team === 0 ? chanceA : 1 - chanceA;
    const speed = line.gamesPlayed < NEW_PLAYER_GAMES ? NEW_PLAYER_SPEED : 1;
    if (winner === null) {
      changes.set(line.playerId, Math.round(speed * K * (0.5 - expected)));
      continue;
    }
    const won = winner === line.team;
    const change = Math.round(speed * (K * ((won ? 1 : 0) - expected) + play.get(line.playerId)!));
    changes.set(line.playerId, won ? Math.max(1, change) : Math.min(-1, change));
  }
  return changes;
}
