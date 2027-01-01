// The Discord server, as the rest of the app sees it.

import type { Lobby } from '../shared/types.ts';

export type Member = { id: string; name: string; avatar: string | null; admin: boolean };

export interface Community {
  readonly name: string;
  /** Null when the user isn't in the Discord server. */
  member(id: string): Promise<Member | null>;
  /** Moves both teams into their own voice channels. Returns how many people moved. */
  splitVoice(lobby: Lobby): Promise<number>;
  /** Brings everyone back together and removes the team channels. */
  mergeVoice(lobbyId: string): Promise<number>;
  /** Tags these people where the lobby is posted, and says how many are still needed. */
  callPlayers(lobby: Lobby, ids: string[], missing: number): Promise<void>;
}
