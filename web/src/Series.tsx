import { Link } from 'react-router';
import type { BestOf, TeamIndex } from '../../shared/types.ts';
import { winsNeeded } from '../../server/core/lobby.ts';
import { MapArt } from './ui.tsx';

/** "Kai leads 1–0", or who took the series once it's decided. */
export function seriesLine(names: [string, string], wins: [number, number], bestOf: BestOf): string {
  const [high, low] = [Math.max(...wins), Math.min(...wins)];
  if (high === 0) return `Best of ${bestOf}`;
  if (high === low) return `Tied ${high}–${low}`;
  const leader = names[wins[0] > wins[1] ? 0 : 1];
  return high >= winsNeeded(bestOf) ? `${leader} wins the series ${high}–${low}` : `${leader} leads ${high}–${low}`;
}

export type SeriesTile = {
  key: string | number;
  map: string | null;
  score: [number, number] | null;
  /** Shown while there's no score. */
  note?: string;
  to?: string;
  current?: boolean;
};

/** The maps of a series side by side, in the order they get played. */
export function SeriesTiles({ tiles, names }: { tiles: SeriesTile[]; names: [string, string] }) {
  return (
    <ol className="series">
      {tiles.map(({ key, map, score, note, to, current }) => {
        const winner: TeamIndex | null = !score || score[0] === score[1] ? null : score[0] > score[1] ? 0 : 1;
        const inside = (
          <>
            <MapArt map={map} kind="list" />
            <strong>{map ?? 'Unknown map'}</strong>
            {score ? (
              <span className={`series-score num ${winner === null ? '' : `t${winner}`}`} aria-label={`${names[0]} ${score[0]}, ${names[1]} ${score[1]}`}>{score[0]}–{score[1]}</span>
            ) : (
              <span className="series-score">{note}</span>
            )}
          </>
        );
        return (
          <li key={key} className={`series-map ${current ? 'is-on' : ''} ${score ? 'is-done' : ''}`}>
            {to ? <Link to={to} aria-current={current ? 'page' : undefined}>{inside}</Link> : <div aria-current={current ? 'step' : undefined}>{inside}</div>}
          </li>
        );
      })}
    </ol>
  );
}
