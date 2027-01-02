// Who killed whom in a game, and the rounds somebody won alone.

/** Everyone on a team of five. */
const ACE = 5;

export type Kill = { round: number; at: number; killer: string; victim: string };

/** By account id, because that's how Valorant reports a game. */
export type Fights = {
  duels: { killer: string; victim: string; kills: number }[];
  /** One for every round won as the last one standing. `against` is how many were left at that point. */
  clutches: { player: string; against: number }[];
  /** One for every round in which someone killed the whole other team. */
  aces: string[];
};

/** `sides` has everyone who played, `winners` the side that won each round. */
export function fightsOf(sides: Map<string, string>, kills: Kill[], winners: Map<number, string>): Fights {
  const duels = new Map<string, Fights['duels'][number]>();
  const clutches: Fights['clutches'] = [];
  const aces: string[] = [];
  for (const [round, unsorted] of Map.groupBy(kills, (kill) => kill.round)) {
    const order = unsorted.toSorted((a, b) => a.at - b.at);
    const victims = new Map<string, Set<string>>();
    for (const { killer, victim } of order) {
      // Dropping the spike on yourself, or hitting a teammate, isn't a duel.
      if (!sides.has(killer) || !sides.has(victim) || sides.get(killer) === sides.get(victim)) continue;
      const key = `${killer} ${victim}`;
      duels.set(key, { killer, victim, kills: (duels.get(key)?.kills ?? 0) + 1 });
      victims.set(killer, (victims.get(killer) ?? new Set()).add(victim));
    }
    for (const [killer, killed] of victims) if (killed.size === ACE) aces.push(killer);
    const clutch = clutchOf(sides, order, winners.get(round));
    if (clutch) clutches.push(clutch);
  }
  return { duels: [...duels.values()], clutches, aces };
}

function clutchOf(sides: Map<string, string>, order: Kill[], winner: string | undefined): Fights['clutches'][number] | null {
  const up = new Set(sides.keys());
  for (const [i, { victim }] of order.entries()) {
    up.delete(victim);
    const mates = [...up].filter((id) => sides.get(id) === winner);
    const against = up.size - mates.length;
    if (mates.length !== 1 || against === 0) continue;
    const player = mates[0]!;
    // Some agents come back to life. Then they weren't alone after all.
    const back = (id: string) => id !== player && sides.get(id) === winner;
    return order.slice(i + 1).some((kill) => back(kill.killer) || back(kill.victim)) ? null : { player, against };
  }
  return null;
}
