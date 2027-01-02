// What stood out: the best player of a game, and the awards for a night or an act.

import type { Award, Duel, MatchSummary, TeamIndex } from '../../shared/types.ts';

/** Two games further apart than this are from different nights. */
const NIGHT_GAP_MS = 5 * 60 * 60_000;
/** Shorter win streaks happen every night. */
const STREAK = 3;
/** A nemesis kills someone at least this often, and this much more than the other way round. */
const NEMESIS_KILLS = 5;
const NEMESIS_LEAD = 3;
/** One on one happens every game. */
const CLUTCH = 2;

const wonBy = ({ score }: Pick<MatchSummary, 'score'>, team: TeamIndex) => score !== null && score[team] > score[team === 0 ? 1 : 0];

/** Highest combat score of all ten, like in Valorant. The same order as the MVP counts in db.ts. */
export function mvpOf({ score, lines }: Pick<MatchSummary, 'score' | 'lines'>): string | null {
  const rated = lines.filter((line) => line.acs !== null);
  rated.sort(
    (a, b) =>
      b.acs! - a.acs! ||
      Number(wonBy({ score }, b.team)) - Number(wonBy({ score }, a.team)) ||
      b.kills! - a.kills! ||
      (a.playerId < b.playerId ? -1 : 1),
  );
  return rated[0]?.playerId ?? null;
}

/** Splits finished games, oldest first, into nights. */
export function nights<T extends { startedAt: number; endedAt: number }>(games: T[]): T[][] {
  const out: T[][] = [];
  for (const game of games) {
    const last = out.at(-1)?.at(-1);
    if (last && game.startedAt - last.endedAt < NIGHT_GAP_MS) out.at(-1)!.push(game);
    else out.push([game]);
  }
  return out;
}

type Tally = { id: string; gained: number; wins: number; losses: number; mvps: number; acs: number; rated: number; run: number; best: number };

/** The awards for some games. Ones nobody earned are left out. */
export function awards(matches: MatchSummary[], period: 'night' | 'act', duels: Duel[] = []): Award[] {
  const games = matches.filter((match) => match.status === 'done' && match.score).sort((a, b) => a.endedAt! - b.endedAt! || a.id - b.id);
  const people = new Map<string, Tally>();
  for (const match of games) {
    for (const line of match.lines) {
      const tally = people.get(line.playerId) ?? { id: line.playerId, gained: 0, wins: 0, losses: 0, mvps: 0, acs: 0, rated: 0, run: 0, best: 0 };
      people.set(line.playerId, tally);
      const won = wonBy(match, line.team);
      tally.gained += line.eloDelta;
      tally[won ? 'wins' : 'losses']++;
      tally.run = won ? tally.run + 1 : 0;
      tally.best = Math.max(tally.best, tally.run);
      if (match.mvp === line.playerId) tally.mvps++;
      if (line.acs !== null) {
        tally.acs += line.acs;
        tally.rated++;
      }
    }
  }
  const everyone = [...people.values()];
  const average = (tally: Tally) => tally.acs / Math.max(1, tally.rated);
  const top = (...by: ((tally: Tally) => number)[]) =>
    [...everyone].sort((a, b) => by.reduce((order, value) => order || value(b) - value(a), 0) || (a.id < b.id ? -1 : 1))[0];
  const out: Award[] = [];

  const mvp = top((t) => t.mvps, average);
  if (mvp && mvp.mvps > 0) {
    out.push({
      kind: 'mvp', title: `MVP of the ${period}`, playerId: mvp.id, matchId: null, map: null,
      value: `${mvp.mvps} ${mvp.mvps === 1 ? 'MVP' : 'MVPs'}`, note: `${Math.round(average(mvp))} ACS on average`,
    });
  }
  const climber = top((t) => t.gained);
  if (climber && climber.gained > 0) {
    out.push({ kind: 'climber', title: 'Biggest climber', playerId: climber.id, matchId: null, map: null, value: `+${climber.gained} Elo`, note: `${climber.wins}W ${climber.losses}L` });
  }
  const names = new Map(games.flatMap((match) => match.lines.map((line) => [line.playerId, line.name] as const)));
  const nemesis = duels
    .map((duel) => ({ ...duel, back: duels.find((other) => other.killer === duel.victim && other.victim === duel.killer)?.kills ?? 0 }))
    .filter(({ kills, back }) => kills >= NEMESIS_KILLS && kills - back >= NEMESIS_LEAD)
    .sort((a, b) => b.kills - b.back - (a.kills - a.back) || b.kills - a.kills || (a.killer < b.killer ? -1 : 1))[0];
  if (nemesis) {
    const { killer, victim, kills, back } = nemesis;
    const name = names.get(victim)!;
    out.push({
      kind: 'nemesis', title: `${name}'s nemesis`, playerId: killer, rivalId: victim, matchId: null, map: null,
      value: `${kills} kills on ${name}`, note: back === 0 ? 'None the other way' : `${back} the other way`,
    });
  }
  const lines = games.flatMap((match) => match.lines.map((line) => ({ match, line })));
  const on = (map: string | null) => (map ? ` on ${map}` : '');
  const won = (id: string) => lines.filter(({ line }) => line.playerId === id).reduce((total, { line }) => total + (line.clutches?.length ?? 0), 0);
  const clutch = lines
    .filter(({ line }) => (line.clutches?.[0] ?? 0) >= CLUTCH)
    .sort((a, b) => b.line.clutches![0]! - a.line.clutches![0]! || won(b.line.playerId) - won(a.line.playerId))[0];
  if (clutch) {
    const { match, line } = clutch;
    const total = won(line.playerId);
    out.push({
      kind: 'clutch', title: 'Biggest clutch', playerId: line.playerId, matchId: match.id, map: match.map,
      value: `1v${line.clutches![0]}${on(match.map)}`, note: total === 1 ? 'The only one they won' : `${total} clutches in all`,
    });
  }
  const aced = Map.groupBy(lines.filter(({ line }) => line.aces), ({ line }) => line.playerId);
  const ace = [...aced.values()].map((all) => ({ ...all[0]!, total: all.reduce((sum, { line }) => sum + line.aces!, 0) })).sort((a, b) => b.total - a.total)[0];
  if (ace) {
    const { match, line, total } = ace;
    out.push({
      kind: 'ace', title: total === 1 ? 'Ace' : 'Most aces', playerId: line.playerId, matchId: match.id, map: match.map,
      value: total === 1 ? 'All five in one round' : `${total} aces`, note: total > 1 ? `The first one${on(match.map)}` : match.map ? `On ${match.map}` : 'Alone against the whole team',
    });
  }
  const best = games
    .flatMap((match) => match.lines.filter((line) => line.acs !== null).map((line) => ({ match, line })))
    .sort((a, b) => b.line.acs! - a.line.acs!)[0];
  if (best) {
    const { kills, deaths, assists } = best.line;
    out.push({
      kind: 'game', title: 'Best game', playerId: best.line.playerId, matchId: best.match.id, map: best.match.map,
      value: `${Math.round(best.line.acs!)} ACS`, note: `${kills}/${deaths}/${assists}${best.match.map ? ` on ${best.match.map}` : ''}`,
    });
  }
  const streak = top((t) => t.best, (t) => t.gained);
  if (streak && streak.best >= STREAK) {
    out.push({ kind: 'streak', title: 'Longest win streak', playerId: streak.id, matchId: null, map: null, value: `${streak.best} in a row`, note: `${streak.wins}W ${streak.losses}L` });
  }
  const gap = ({ score }: MatchSummary) => Math.abs(score![0] - score![1]);
  const beating = [...games].sort((a, b) => gap(b) - gap(a))[0];
  if (beating) {
    const [a, b] = beating.score!;
    const [winner, loser] = a > b ? beating.teamNames : [beating.teamNames[1], beating.teamNames[0]];
    out.push({
      kind: 'beating', title: 'Worst beating', playerId: null, matchId: beating.id, map: beating.map,
      value: `${Math.max(a, b)}–${Math.min(a, b)}`, note: `${winner} over ${loser}${beating.map ? ` on ${beating.map}` : ''}`,
    });
  }
  return out;
}
