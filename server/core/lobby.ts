// The rules of a lobby, from the first join to the final score.
// Pure: takes a lobby and an action, returns the next lobby. The website and the
// Discord bot both go through here, so they can never disagree about what's allowed.

import type { BestOf, GameId, Lobby, LobbyAction, LobbySettings, PlayerCard, Side, TeamIndex } from '../../shared/types.ts';
import { fairTeams, type BalancePlayer } from './balance.ts';

export const TEAM_SIZE = 5;
export const LOBBY_SIZE = TEAM_SIZE * 2;
const VOTE_SECONDS = 45;

/** A rule was broken. The message is shown to the player as is. */
export class LobbyError extends Error {}

/** The bot knows everyone who has sat in voice, and not all of them play. */
export const plays = (card: Pick<PlayerCard, 'riot' | 'games'>) => card.riot !== null || card.games > 0;

export type Context = {
  actorId: string;
  isAdmin: boolean;
  now: number;
  /** Ratings and roles, for balancing and for auto-picks. */
  player: (id: string) => BalancePlayer;
  mapPool: string[];
  lastMap: string | null;
  random: () => number;
};

export const DEFAULT_SETTINGS: LobbySettings = {
  mode: 'captains',
  captainMethod: 'top',
  mapMethod: 'veto',
  bestOf: 1,
  turnSeconds: 30,
};

export function createLobby(id: string, game: GameId, hostId: string, settings: Partial<LobbySettings>, now: number): Lobby {
  return {
    id,
    game,
    status: 'open',
    hostId,
    createdAt: now,
    touchedAt: now,
    settings: cleanSettings({ ...DEFAULT_SETTINGS, ...settings }),
    members: [hostId],
    volunteers: [],
    ...emptyRound(),
  };
}

function emptyRound() {
  return {
    options: [],
    votes: {},
    teams: [[], []] as [string[], string[]],
    captains: null,
    picks: [],
    mapPool: [],
    bans: [],
    maps: [],
    map: null,
    startSide: null,
    deadline: null,
    matchId: null,
    report: null,
  } satisfies Partial<Lobby>;
}

function cleanSettings(s: LobbySettings): LobbySettings {
  const oneOf = <T extends string | number>(value: T, allowed: readonly T[], fallback: T) => (allowed.includes(value) ? value : fallback);
  const seconds = Number.isFinite(s.turnSeconds) ? Math.round(s.turnSeconds) : DEFAULT_SETTINGS.turnSeconds;
  return {
    mode: oneOf(s.mode, ['balanced', 'captains'], DEFAULT_SETTINGS.mode),
    captainMethod: oneOf(s.captainMethod, ['top', 'volunteer', 'random'], DEFAULT_SETTINGS.captainMethod),
    mapMethod: oneOf(s.mapMethod, ['veto', 'random'], DEFAULT_SETTINGS.mapMethod),
    bestOf: oneOf(s.bestOf, [1, 3, 5], DEFAULT_SETTINGS.bestOf),
    turnSeconds: Math.min(120, Math.max(10, seconds)),
  };
}

// ---- Turn order -----------------------------------------------------------

/** Snake order: A, B B, A A, B B, A. Team 0 has the lower-rated captain and picks first. */
export function draftTurn(picksMade: number): TeamIndex {
  return Math.floor((picksMade + 1) / 2) % 2 === 0 ? 0 : 1;
}

/** Team 1 picked players second, so it goes first here. After that they alternate. */
export function mapTurn(stepsMade: number): TeamIndex {
  return stepsMade % 2 === 0 ? 1 : 0;
}

export type MapStep = 'ban' | 'pick';

/**
 * What the captains do, in order, to get from the pool to the maps they play. The map
 * that's left at the end is always the last one. With seven maps:
 * one map: six bans. Best of 3: ban, ban, pick, pick, ban, ban. Best of 5: ban, ban, four picks.
 */
export function mapSteps(poolSize: number, bestOf: BestOf): MapStep[] {
  const bans = Math.max(0, poolSize - bestOf);
  const opening = Math.min(2, bans);
  return [
    ...Array<MapStep>(opening).fill('ban'),
    ...Array<MapStep>(bestOf - 1).fill('pick'),
    ...Array<MapStep>(bans - opening).fill('ban'),
  ];
}

export function mapStepsMade(lobby: Lobby): number {
  return lobby.bans.length + lobby.maps.filter((map) => map.pickedBy !== null).length;
}

/** What the captain on the clock has to do: ban or pick. Null when there's nothing left to do. */
export function mapStep(lobby: Lobby): MapStep | null {
  return mapSteps(lobby.mapPool.length, lobby.settings.bestOf)[mapStepsMade(lobby)] ?? null;
}

/** Whoever didn't pick the map chooses the side. Team 1 does on the decider. */
function sideTurn(lobby: Lobby): TeamIndex {
  return lobby.maps.find((map) => map.startSide === null)?.pickedBy === 1 ? 0 : 1;
}

/** The team that has to act now, if it's a captain's turn. */
export function turnOf(lobby: Lobby): TeamIndex | null {
  if (lobby.status === 'drafting') return draftTurn(lobby.picks.length);
  if (lobby.status === 'veto') return mapTurn(mapStepsMade(lobby));
  if (lobby.status === 'side') return sideTurn(lobby);
  return null;
}

export function starters(lobby: Lobby): string[] {
  return lobby.members.slice(0, LOBBY_SIZE);
}

/** Players still waiting to be picked. */
export function undrafted(lobby: Lobby): string[] {
  const taken = new Set(lobby.teams.flat());
  return starters(lobby).filter((id) => !taken.has(id));
}

export function remainingMaps(lobby: Lobby): string[] {
  const used = new Set([...lobby.bans, ...lobby.maps].map((entry) => entry.map));
  return lobby.mapPool.filter((map) => !used.has(map));
}

/** Maps won per team. */
export function seriesScore(maps: { score: [number, number] | null }[]): [number, number] {
  const won = (team: TeamIndex) => maps.filter(({ score }) => score && score[team] > score[team === 0 ? 1 : 0]).length;
  return [won(0), won(1)];
}

export function winsNeeded(bestOf: BestOf): number {
  return Math.ceil(bestOf / 2);
}

export function teamOf(lobby: Lobby, playerId: string): TeamIndex | null {
  return lobby.teams[0].includes(playerId) ? 0 : lobby.teams[1].includes(playerId) ? 1 : null;
}

export function isActive(lobby: Lobby): boolean {
  return lobby.status !== 'finished' && lobby.status !== 'cancelled';
}

/** Valorant scores: first to 13, or overtime once both teams have 12. */
export function isValidScore([a, b]: [number, number]): boolean {
  if (![a, b].every((n) => Number.isInteger(n) && n >= 0 && n <= 60)) return false;
  const [high, low] = [Math.max(a, b), Math.min(a, b)];
  if (high === 13) return low <= 11;
  return high > 13 && low >= 12 && high > low && high - low <= 2;
}

// ---- Actions --------------------------------------------------------------

function need(condition: boolean, message: string): asserts condition {
  if (!condition) throw new LobbyError(message);
}

export function applyAction(lobby: Lobby, action: LobbyAction, ctx: Context): Lobby {
  const me = ctx.actorId;
  const isHost = me === lobby.hostId || ctx.isAdmin;
  const needHost = () => need(isHost, 'Only the host can do that.');
  const needOpen = () => need(lobby.status === 'open', 'Teams are already being made.');
  need(isActive(lobby), 'This lobby is closed.');

  switch (action.type) {
    case 'join':
      needOpen();
      need(!lobby.members.includes(me), "You're already in.");
      return { ...lobby, members: [...lobby.members, me] };

    case 'leave':
      need(lobby.members.includes(me), "You're not in this lobby.");
      need(lobby.status === 'open' || !starters(lobby).includes(me), 'Teams are already being made. Ask the host to restart the lobby if you have to go.');
      return remove(lobby, me);

    case 'kick':
      needHost();
      needOpen();
      need(lobby.members.includes(action.playerId), "They're not in this lobby.");
      return remove(lobby, action.playerId);

    case 'settings':
      needHost();
      needOpen();
      return { ...lobby, settings: cleanSettings({ ...lobby.settings, ...action.settings }) };

    case 'volunteer': {
      needOpen();
      need(lobby.members.includes(me), 'Join the lobby first.');
      const others = lobby.volunteers.filter((id) => id !== me);
      return { ...lobby, volunteers: action.on ? [...others, me] : others };
    }

    case 'start':
      needHost();
      needOpen();
      need(lobby.members.length >= LOBBY_SIZE, `You need ${LOBBY_SIZE} players to start. ${LOBBY_SIZE - lobby.members.length} to go.`);
      need(ctx.mapPool.length >= lobby.settings.bestOf, `A best of ${lobby.settings.bestOf} needs ${lobby.settings.bestOf} maps, and the pool only has ${ctx.mapPool.length}.`);
      // Fixed from here on, so a pool change can't mess up a lobby that's already going.
      lobby = { ...lobby, mapPool: ctx.mapPool };
      return lobby.settings.mode === 'balanced' ? startVote(lobby, ctx) : startDraft(lobby, ctx);

    case 'vote': {
      need(lobby.status === 'voting', "There's no vote right now.");
      need(starters(lobby).includes(me), 'Only the ten players can vote.');
      need(lobby.options[action.option] !== undefined, "That option doesn't exist.");
      const votes = { ...lobby.votes, [me]: action.option };
      const next = { ...lobby, votes };
      return Object.keys(votes).length === LOBBY_SIZE ? lockTeams(next, winningOption(next), ctx) : next;
    }

    case 'lock':
      needHost();
      need(lobby.status === 'voting', "There's nothing to lock.");
      need(action.option === undefined || lobby.options[action.option] !== undefined, "That option doesn't exist.");
      return lockTeams(lobby, action.option ?? winningOption(lobby), ctx);

    case 'pick':
      need(lobby.status === 'drafting', "The draft isn't running.");
      needTurn(lobby, me);
      need(undrafted(lobby).includes(action.playerId), 'That player is already taken.');
      return pick(lobby, action.playerId, false, ctx);

    case 'ban':
    case 'pickMap': {
      const step = action.type === 'ban' ? 'ban' : 'pick';
      need(lobby.status === 'veto', "It's not time to choose maps.");
      needTurn(lobby, me);
      need(mapStep(lobby) === step, step === 'ban' ? "You're picking a map now, not banning one." : "You're banning a map now, not picking one.");
      need(remainingMaps(lobby).includes(action.map), 'That map is already taken.');
      return takeMap(lobby, action.map, false, ctx);
    }

    case 'side':
      need(lobby.status === 'side', "It's not time to pick a side.");
      needTurn(lobby, me);
      need(action.side === 'attack' || action.side === 'defense', 'Pick attack or defense.');
      return chooseSide(lobby, action.side, ctx);

    case 'report':
      need(lobby.status === 'live', "The game hasn't started.");
      need(teamOf(lobby, me) !== null || isHost, 'Only players in this game can report the score.');
      need(action.matchId === undefined || action.matchId === lobby.matchId, 'That map already has its result.');
      need(Array.isArray(action.score) && isValidScore(action.score), "That isn't a finished Valorant score. It's first to 13, or overtime from 12-12.");
      return { ...lobby, report: { score: action.score, by: me } };

    case 'reject':
      need(lobby.report !== null, "There's no score to reject.");
      need(teamOf(lobby, me) !== null || isHost, 'Only players in this game can do that.');
      return { ...lobby, report: null };

    case 'confirm': {
      need(lobby.status === 'live' && lobby.report !== null, "There's no score to confirm.");
      const mine = teamOf(lobby, me);
      const theirs = teamOf(lobby, lobby.report.by);
      need(ctx.isAdmin || (mine !== null && mine !== theirs), 'Someone on the other team has to confirm the score.');
      return finishMap(lobby, lobby.report.score);
    }

    case 'swap':
      needHost();
      need(lobby.status !== 'open', "The lobby hasn't started yet, so they can just leave and join.");
      need(starters(lobby).includes(action.out), "They're not one of the ten players.");
      need(!starters(lobby).includes(action.in), "They're already playing.");
      return swapPlayer(lobby, action.out, action.in, ctx);

    case 'reset':
      needHost();
      need(lobby.status !== 'open', "The lobby hasn't started yet.");
      return { ...lobby, status: 'open', ...emptyRound() };

    case 'cancel':
      needHost();
      return { ...lobby, status: 'cancelled', deadline: null };

    default:
      throw new LobbyError('Unknown action.');
  }
}

/** Runs when a turn or a vote is out of time. */
export function applyTimeout(lobby: Lobby, ctx: Context): Lobby {
  if (lobby.deadline === null || ctx.now < lobby.deadline) return lobby;
  switch (lobby.status) {
    case 'voting':
      return lockTeams(lobby, winningOption(lobby), ctx);
    case 'drafting':
      return pick(lobby, highestRated(undrafted(lobby), ctx)[0]!, true, ctx);
    case 'veto':
      return takeMap(lobby, choice(remainingMaps(lobby), ctx), true, ctx);
    case 'side':
      return chooseSide(lobby, choice<Side>(['attack', 'defense'], ctx), ctx);
    default:
      return { ...lobby, deadline: null };
  }
}

/** Puts someone in another player's exact place: same team, same spot, and captain if they were. */
export function swapPlayer(lobby: Lobby, out: string, incoming: string, ctx: Context): Lobby {
  const swap = (id: string) => (id === out ? incoming : id);
  const members = lobby.members.filter((id) => id !== incoming).map(swap);
  const next: Lobby = {
    ...lobby,
    members,
    hostId: lobby.hostId === out ? members.find((id) => id !== incoming)! : lobby.hostId,
    volunteers: lobby.volunteers.filter((id) => id !== out),
    teams: [lobby.teams[0].map(swap), lobby.teams[1].map(swap)],
    captains: lobby.captains && [swap(lobby.captains[0]), swap(lobby.captains[1])],
    picks: lobby.picks.map((entry) => ({ ...entry, playerId: swap(entry.playerId) })),
    report: lobby.report?.by === out ? null : lobby.report,
  };
  // Different people, so different fair splits.
  if (lobby.status === 'voting') return startVote(next, ctx);
  // Whoever came in gets a full turn.
  return lobby.deadline === null ? next : { ...next, deadline: deadline(next, ctx) };
}

/** Who could come in, likeliest first: subs, people in voice, then everyone else who plays. `busy` are in a lobby already. */
export function standIns<T extends Pick<PlayerCard, 'id' | 'inVoice' | 'riot' | 'games'>>(lobby: Pick<Lobby, 'members'>, cards: T[], busy: Set<string>): T[] {
  const playing = new Set(lobby.members.slice(0, LOBBY_SIZE));
  const subs = lobby.members.slice(LOBBY_SIZE);
  const order = (card: T) => (subs.includes(card.id) ? 0 : card.inVoice ? 1 : 2);
  return cards
    .filter((card) => !playing.has(card.id) && (subs.includes(card.id) || (!busy.has(card.id) && (card.inVoice || plays(card)))))
    .sort((a, b) => order(a) - order(b));
}

// ---- Steps ----------------------------------------------------------------

function needTurn(lobby: Lobby, playerId: string) {
  const turn = turnOf(lobby);
  need(lobby.captains?.includes(playerId) === true, 'Only captains can do that.');
  need(turn !== null && lobby.captains![turn] === playerId, "It's the other captain's turn.");
}

function remove(lobby: Lobby, playerId: string): Lobby {
  const members = lobby.members.filter((id) => id !== playerId);
  const volunteers = lobby.volunteers.filter((id) => id !== playerId);
  if (members.length === 0) return { ...lobby, members, volunteers, status: 'cancelled' };
  return { ...lobby, members, volunteers, hostId: lobby.hostId === playerId ? members[0]! : lobby.hostId };
}

function deadline(lobby: Lobby, ctx: Context): number {
  return ctx.now + lobby.settings.turnSeconds * 1000;
}

function choice<T>(items: T[], ctx: Context): T {
  return items[Math.min(items.length - 1, Math.floor(ctx.random() * items.length))]!;
}

function highestRated(ids: string[], ctx: Context): string[] {
  return [...ids].sort((a, b) => ctx.player(b).elo - ctx.player(a).elo);
}

function startVote(lobby: Lobby, ctx: Context): Lobby {
  const options = fairTeams(starters(lobby).map(ctx.player));
  return { ...lobby, status: 'voting', options, votes: {}, deadline: ctx.now + VOTE_SECONDS * 1000 };
}

function winningOption(lobby: Lobby): number {
  const counts = lobby.options.map((_, i) => Object.values(lobby.votes).filter((vote) => vote === i).length);
  // Ties go to the fairer split, which is listed first.
  return counts.indexOf(Math.max(...counts));
}

function lockTeams(lobby: Lobby, option: number, ctx: Context): Lobby {
  const { teams } = lobby.options[option]!;
  const captains: [string, string] = [highestRated(teams[0], ctx)[0]!, highestRated(teams[1], ctx)[0]!];
  return startMaps({ ...lobby, teams, captains }, ctx);
}

export function chooseCaptains(lobby: Lobby, ctx: Context): [string, string] {
  const pool = starters(lobby);
  let pair: string[];
  const volunteers = highestRated(lobby.volunteers.filter((id) => pool.includes(id)), ctx);
  if (lobby.settings.captainMethod === 'volunteer' && volunteers.length > 0) {
    if (volunteers.length === 1) {
      // One volunteer plays against whoever is closest to them in Elo.
      const elo = ctx.player(volunteers[0]!).elo;
      const others = pool.filter((id) => id !== volunteers[0]);
      others.sort((a, b) => Math.abs(ctx.player(a).elo - elo) - Math.abs(ctx.player(b).elo - elo));
      pair = [volunteers[0]!, others[0]!];
    } else {
      // The two volunteers closest to each other in Elo.
      const gap = (i: number) => ctx.player(volunteers[i]!).elo - ctx.player(volunteers[i + 1]!).elo;
      let best = 0;
      for (let i = 1; i < volunteers.length - 1; i++) if (gap(i) < gap(best)) best = i;
      pair = [volunteers[best]!, volunteers[best + 1]!];
    }
  } else if (lobby.settings.captainMethod === 'random') {
    const first = choice(pool, ctx);
    pair = [first, choice(pool.filter((id) => id !== first), ctx)];
  } else {
    pair = highestRated(pool, ctx).slice(0, 2);
  }
  // The lower-rated captain is team 0 and picks first.
  const [low, high] = [...pair].sort((a, b) => ctx.player(a).elo - ctx.player(b).elo);
  return [low!, high!];
}

function startDraft(lobby: Lobby, ctx: Context): Lobby {
  const captains = chooseCaptains(lobby, ctx);
  return {
    ...lobby,
    status: 'drafting',
    captains,
    teams: [[captains[0]], [captains[1]]],
    picks: [],
    deadline: deadline(lobby, ctx),
  };
}

function pick(lobby: Lobby, playerId: string, auto: boolean, ctx: Context): Lobby {
  const team = draftTurn(lobby.picks.length);
  const teams: [string[], string[]] = [[...lobby.teams[0]], [...lobby.teams[1]]];
  teams[team].push(playerId);
  const next: Lobby = { ...lobby, teams, picks: [...lobby.picks, { playerId, team, auto }], deadline: deadline(lobby, ctx) };
  const left = undrafted(next);
  // Nothing to choose between when one player is left.
  if (left.length === 1) return pick(next, left[0]!, true, ctx);
  return left.length === 0 ? startMaps(next, ctx) : next;
}

function startMaps(lobby: Lobby, ctx: Context): Lobby {
  const { mapPool: pool, settings } = lobby;
  if (settings.mapMethod === 'veto' && pool.length > 1) return nextMapStep(lobby, ctx);

  const fresh = pool.filter((map) => map !== ctx.lastMap);
  const left = [...(fresh.length >= settings.bestOf ? fresh : pool)];
  let side = choice<Side>(['attack', 'defense'], ctx);
  const maps = Array.from({ length: settings.bestOf }, () => {
    const map = choice(left, ctx);
    left.splice(left.indexOf(map), 1);
    const entry = { map, pickedBy: null, startSide: side, matchId: null, score: null };
    side = otherSide(side); // Take turns starting on attack.
    return entry;
  });
  return startMap({ ...lobby, maps }, 0);
}

/** Moves on to whatever comes next: a side, another ban or pick, the decider, or the game. */
function nextMapStep(lobby: Lobby, ctx: Context): Lobby {
  const waiting = lobby.maps.find((map) => map.startSide === null);
  if (waiting) return { ...lobby, status: 'side', map: waiting.map, deadline: deadline(lobby, ctx) };
  if (mapStep(lobby) !== null) return { ...lobby, status: 'veto', map: null, deadline: deadline(lobby, ctx) };
  if (lobby.maps.length < lobby.settings.bestOf) {
    const decider = { map: remainingMaps(lobby)[0]!, pickedBy: null, startSide: null, matchId: null, score: null };
    return nextMapStep({ ...lobby, maps: [...lobby.maps, decider] }, ctx);
  }
  return startMap(lobby, 0);
}

/** Bans or picks a map, whichever it's time for. */
function takeMap(lobby: Lobby, map: string, auto: boolean, ctx: Context): Lobby {
  const team = mapTurn(mapStepsMade(lobby));
  if (mapStep(lobby) === 'ban') return nextMapStep({ ...lobby, bans: [...lobby.bans, { map, team, auto }] }, ctx);
  return nextMapStep({ ...lobby, maps: [...lobby.maps, { map, pickedBy: team, startSide: null, matchId: null, score: null }] }, ctx);
}

const otherSide = (side: Side): Side => (side === 'attack' ? 'defense' : 'attack');

function chooseSide(lobby: Lobby, side: Side, ctx: Context): Lobby {
  // Stored for team 0, whoever chose it.
  const startSide = sideTurn(lobby) === 0 ? side : otherSide(side);
  const at = lobby.maps.findIndex((map) => map.startSide === null);
  return nextMapStep({ ...lobby, maps: lobby.maps.map((map, i) => (i === at ? { ...map, startSide } : map)) }, ctx);
}

function startMap(lobby: Lobby, index: number): Lobby {
  const { map, startSide } = lobby.maps[index]!;
  return { ...lobby, status: 'live', map, startSide, matchId: null, report: null, deadline: null };
}

/** The map being played now, as a position in `maps`. -1 once they're all done. */
export function currentMap(lobby: Lobby): number {
  return lobby.maps.findIndex((map) => map.score === null);
}

/** Records a map. Then it's on to the next one, unless a team has already won the series. */
export function finishMap(lobby: Lobby, score: [number, number]): Lobby {
  const at = currentMap(lobby);
  const maps = lobby.maps.map((map, i) => (i === at ? { ...map, score } : map));
  const next: Lobby = { ...lobby, maps, report: null };
  const over = Math.max(...seriesScore(maps)) >= winsNeeded(lobby.settings.bestOf) || at === maps.length - 1;
  return over ? { ...next, status: 'finished' } : startMap(next, at + 1);
}
