// Predictions: made-up points on who wins. Nothing here is worth anything but bragging.

import type { Bet, Predictor, TeamIndex } from '../../shared/types.ts';
import { LobbyError } from './lobby.ts';

export const START_POINTS = 1000;
/** Nobody can go broke: anyone who drops under this is topped up to it. */
export const LEAST_POINTS = 100;
/** Setting up the custom game takes a few minutes. After that, people could bet on what they see. */
export const BETTING_MS = 5 * 60_000;
export const STAKES = [50, 100, 250, 500];

export type StoredBet = {
  matchId: number;
  playerId: string;
  team: TeamIndex;
  stake: number;
  /** The chance their team had when they placed it. */
  chance: number;
  /** Null while the game is being played. */
  winner: TeamIndex | null;
};

/** An underdog pays more, so there's no safe pick: every bet is worth its stake on average. */
export const payout = (stake: number, chance: number) => Math.round(stake / chance);

export const toBet = ({ playerId, team, stake, chance }: StoredBet): Bet => ({ playerId, team, stake, pays: payout(stake, chance) });

/** Everyone's points, from every bet in the order the games ended. Worked out each time, so a corrected score just works. */
export function predictors(bets: StoredBet[]): Predictor[] {
  const people = new Map<string, Predictor>();
  for (const bet of bets) {
    const person = people.get(bet.playerId) ?? { playerId: bet.playerId, points: START_POINTS, riding: 0, right: 0, wrong: 0 };
    people.set(bet.playerId, person);
    if (bet.winner === null) {
      person.riding += bet.stake;
    } else if (bet.winner === bet.team) {
      person.right++;
      person.points += payout(bet.stake, bet.chance) - bet.stake;
    } else {
      person.wrong++;
      person.points = Math.max(LEAST_POINTS, person.points - bet.stake);
    }
  }
  return [...people.values()].sort((a, b) => b.points - a.points || b.right - a.right || (a.playerId < b.playerId ? -1 : 1));
}

/** Checks a new bet. `free` is what they have that isn't on another game. */
export function checkBet(bet: { team: unknown; stake: unknown }, free: number): asserts bet is { team: TeamIndex; stake: number } {
  if (bet.team !== 0 && bet.team !== 1) throw new LobbyError('Pick a team.');
  if (!Number.isInteger(bet.stake) || (bet.stake as number) < 1) throw new LobbyError('Put at least one point on it.');
  if ((bet.stake as number) > free) throw new LobbyError(free === 0 ? 'All your points are on other games.' : `You only have ${free} points to use.`);
}
