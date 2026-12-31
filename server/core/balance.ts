// Splitting ten players into two fair teams.

import type { Role, TeamOption } from '../../shared/types.ts';
import { average, winChance } from './elo.ts';

export type BalancePlayer = {
  id: string;
  elo: number;
  roles: Role[];
  /** One person they'd like on their team, and one they'd rather not have. */
  prefer?: string | null;
  avoid?: string | null;
};

/**
 * How many Elo points less fair a split may be to give people who they want.
 * That moves the odds by about 2%, so nobody pays for it with a lopsided game.
 */
export const WISH_ROOM = 15;

const ROLES: Role[] = ['Duelist', 'Initiator', 'Controller', 'Sentinel'];

/** Every way to choose `size` items, always including the first one (so no mirrored duplicates). */
function splits<T>(items: T[], size: number): T[][] {
  const [first, ...rest] = items;
  if (first === undefined) return [];
  const out: T[][] = [];
  const walk = (start: number, chosen: T[]) => {
    if (chosen.length === size) {
      out.push(chosen);
      return;
    }
    for (let i = start; i < rest.length; i++) walk(i + 1, [...chosen, rest[i]!]);
  };
  walk(0, [first]);
  return out;
}

function spread(elos: number[]): number {
  const mean = average(elos);
  return Math.sqrt(average(elos.map((elo) => (elo - mean) ** 2)));
}

/** Roles somebody in the lobby plays, but nobody on this team does. */
function missingRoles(team: BalancePlayer[], available: Set<Role>): number {
  // Someone who set no roles could fill anything, so they cover one gap.
  const flexible = team.filter((p) => p.roles.length === 0).length;
  const covered = new Set(team.flatMap((p) => p.roles));
  const missing = ROLES.filter((role) => available.has(role) && !covered.has(role)).length;
  return Math.max(0, missing - flexible);
}

/** Lower is fairer. Measured in Elo points, so the weights are easy to reason about. */
export function unfairness(a: BalancePlayer[], b: BalancePlayer[]): number {
  const eloA = a.map((p) => p.elo);
  const eloB = b.map((p) => p.elo);
  const available = new Set([...a, ...b].flatMap((p) => p.roles));
  return (
    Math.abs(average(eloA) - average(eloB)) +
    // Two stars and three beginners is not a fair match for five average players.
    Math.abs(spread(eloA) - spread(eloB)) * 0.25 +
    (missingRoles(a, available) + missingRoles(b, available)) * 6
  );
}

/** Prefer and avoid picks that this split follows, out of the ones about somebody who's playing. */
function countWishes(a: BalancePlayer[], b: BalancePlayer[]): TeamOption['wishes'] {
  const team = new Map([...a.map((p) => [p.id, 0] as const), ...b.map((p) => [p.id, 1] as const)]);
  let met = 0;
  let total = 0;
  for (const { id, prefer, avoid } of [...a, ...b]) {
    if (prefer && team.has(prefer)) {
      total++;
      if (team.get(prefer) === team.get(id)) met++;
    }
    if (avoid && team.has(avoid)) {
      total++;
      if (team.get(avoid) !== team.get(id)) met++;
    }
  }
  return { met, total };
}

/**
 * The fairest splits, best first. Among splits that are about as fair as the fairest one,
 * those that follow more prefer and avoid picks go first. Each option differs from the ones before it by at
 * least two swapped players, so a vote is a real choice.
 */
export function fairTeams(players: BalancePlayer[], count = 3): TeamOption[] {
  const size = players.length / 2;
  const all = splits(players, size)
    .map((a) => {
      const ids = new Set(a.map((p) => p.id));
      const b = players.filter((p) => !ids.has(p.id));
      return { a, b, cost: unfairness(a, b), wishes: countWishes(a, b) };
    });
  const limit = Math.min(...all.map((split) => split.cost)) + WISH_ROOM;
  // Past the limit, wishes don't count at all.
  const met = (split: (typeof all)[number]) => (split.cost <= limit ? split.wishes.met : -1);
  all.sort((x, y) => met(y) - met(x) || x.cost - y.cost);

  const chosen: typeof all = [];
  for (const candidate of all) {
    if (chosen.length === count) break;
    const distinct = chosen.every((other) => {
      const ids = new Set(other.a.map((p) => p.id));
      const same = candidate.a.filter((p) => ids.has(p.id)).length;
      return Math.min(size - same, same) >= Math.min(2, Math.floor(size / 2));
    });
    if (distinct) chosen.push(candidate);
  }

  const byElo = (team: BalancePlayer[]) => [...team].sort((x, y) => y.elo - x.elo).map((p) => p.id);
  return chosen.map(({ a, b, wishes }) => {
    const avg: [number, number] = [average(a.map((p) => p.elo)), average(b.map((p) => p.elo))];
    return {
      teams: [byElo(a), byElo(b)],
      avg: [Math.round(avg[0]), Math.round(avg[1])],
      winChance: winChance(avg[0], avg[1]),
      wishes,
    };
  });
}
