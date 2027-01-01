import { Link, useParams } from 'react-router';
import type { Night } from '../../../shared/types.ts';
import { Awards } from '../Awards.tsx';
import { formatTime, nightOf, useApi, useTitle } from '../lib.ts';
import { useStore } from '../store.ts';
import { Notice } from '../ui.tsx';
import { MatchList } from './Matches.tsx';

export function NightPage() {
  const { matchId } = useParams();
  const change = useStore((s) => s.match?.seq);
  const { data: night, error } = useApi<Night>(`/nights/${matchId}`, change);
  const name = night ? nightOf(night.matches[0]!.endedAt!) : '';
  useTitle(name && `${name} recap`);
  if (error) return <Notice title="No such night" action={<Link className="btn btn-primary" to="/matches">All matches</Link>}>{error}</Notice>;
  if (!night) return <div className="page" />;
  const { matches, awards } = night;
  return (
    <div className="page">
      <header className="night-head">
        <h1 className="page-title">{name}</h1>
        <p>{matches.length} {matches.length === 1 ? 'game' : 'games'}, {formatTime(matches[0]!.startedAt)} to {formatTime(matches.at(-1)!.endedAt!)}</p>
      </header>
      <Awards awards={awards} />
      <MatchList matches={matches.toReversed()} />
    </div>
  );
}
