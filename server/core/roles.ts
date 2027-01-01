// Which roles someone plays, worked out from the agents they play.

import type { Role } from '../../shared/types.ts';

/** A role counts from a quarter of their games. There are four roles, so the most played one always does. */
const ENOUGH = 0.25;

/** The roles someone really plays, most played first. */
export function rolesPlayed(agents: { agent: string; games: number }[], roleOf: Map<string, Role>): Role[] {
  const games = new Map<Role, number>();
  let total = 0;
  for (const { agent, games: n } of agents) {
    const role = roleOf.get(agent);
    if (!role) continue;
    games.set(role, (games.get(role) ?? 0) + n);
    total += n;
  }
  return [...games].filter(([, n]) => n >= total * ENOUGH).sort(([, a], [, b]) => b - a).map(([role]) => role);
}
