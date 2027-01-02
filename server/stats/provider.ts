// What the app needs from a stats source. HenrikDev is the real one; the demo has a fake.

import type { Act, MapTally, PlayedAgents } from '../../shared/types.ts';
import type { Fights } from '../core/fights.ts';

/** What someone's Valorant history says about them. */
export type Played = PlayedAgents & { maps: MapTally[] };

export type ExternalAccount = { puuid: string; handle: string; region: string };
export type ExternalRank = { tier: number; rr: number; peakTier: number };

export type ExternalPlayer = {
  puuid: string;
  handle: string;
  side: 'Red' | 'Blue';
  agent: string | null;
  kills: number;
  deaths: number;
  assists: number;
  acs: number;
  adr: number;
  hs: number;
  firstKills: number;
};

export type ExternalMatch = {
  id: string;
  map: string | null;
  startedAt: number;
  endedAt: number;
  score: { Red: number; Blue: number };
  players: ExternalPlayer[];
  fights: Fights;
};

export interface StatsProvider {
  readonly enabled: boolean;
  account(name: string, tag: string): Promise<ExternalAccount>;
  rank(puuid: string, region: string): Promise<ExternalRank>;
  /** What they play in Valorant this act, or lately if they've barely played it. Null if they haven't at all. */
  agents(puuid: string, region: string, act: Act | null): Promise<Played | null>;
  /** The player's latest finished custom games, newest first. */
  customGames(puuid: string, region: string): Promise<ExternalMatch[]>;
  /** One game by its id. Null if it's gone. */
  match(id: string, region: string): Promise<ExternalMatch | null>;
  /** Names of the maps in the competitive queue right now, or null if unknown. */
  mapPool(): Promise<string[] | null>;
}

/** Something the player can understand and act on, such as a mistyped Riot ID. */
export class StatsError extends Error {}

const DIVISIONS = ['Iron', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Diamond', 'Ascendant', 'Immortal'];

export function tierName(tier: number): string {
  if (tier === 27) return 'Radiant';
  if (tier < 3 || tier > 27) return 'Unranked';
  return `${DIVISIONS[Math.floor((tier - 3) / 3)]} ${((tier - 3) % 3) + 1}`;
}

export function parseRiotId(text: string): { name: string; tag: string } {
  // Tags can have a space inside, like "NUM 1".
  const match = /^\s*(.{3,16}?)\s*#\s*([^\s#][^#]{1,3}[^\s#])\s*$/u.exec(text);
  if (!match || match[1]!.includes('#')) {
    throw new StatsError('Enter your full Riot ID, like Name#TAG. You can copy it from your Valorant profile.');
  }
  return { name: match[1]!, tag: match[2]! };
}

/** Used until someone adds an API key. Everything still works with scores entered by hand. */
export const noStats: StatsProvider = {
  enabled: false,
  account: async () => {
    throw new StatsError("Rank lookup isn't set up on this server yet.");
  },
  rank: async () => ({ tier: 0, rr: 0, peakTier: 0 }),
  agents: async () => null,
  customGames: async () => [],
  match: async () => null,
  mapPool: async () => null,
};
