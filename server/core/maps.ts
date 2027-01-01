// How a team does on a map: what its five players did there on their own, added up.

import type { MapTally, PlayerCard } from '../../shared/types.ts';

/** With fewer games than this, a win rate says nothing. */
const ENOUGH_GAMES = 5;

export type MapRecord = { games: number; wins: number; /** 0 to 100, or null with too few games. */ rate: number | null };

/** Adds up the same map from several lists. */
export function addMaps(...lists: MapTally[][]): MapTally[] {
  const total = new Map<string, MapTally>();
  for (const { map, games, wins } of lists.flat()) {
    const sum = total.get(map) ?? { map, games: 0, wins: 0 };
    total.set(map, { map, games: sum.games + games, wins: sum.wins + wins });
  }
  return [...total.values()];
}

export function mapRecord(team: string[], map: string, card: (id: string) => Pick<PlayerCard, 'maps'> | undefined): MapRecord {
  const { games, wins } = addMaps(team.flatMap((id) => card(id)?.maps.filter((tally) => tally.map === map) ?? []))[0] ?? { games: 0, wins: 0 };
  return { games, wins, rate: games < ENOUGH_GAMES ? null : Math.round((wins / games) * 100) };
}
