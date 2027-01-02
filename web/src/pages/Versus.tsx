import { Link, Navigate, useNavigate, useParams } from 'react-router';
import { plays } from '../../../server/core/lobby.ts';
import type { PlayerCard, TeamIndex, Versus, VersusSide } from '../../../shared/types.ts';
import { DuelBar } from '../Duels.tsx';
import { fixed, useApi, useTitle } from '../lib.ts';
import { useMe, useStore } from '../store.ts';
import { AgentArt, BigName, Notice } from '../ui.tsx';
import { MatchList } from './Matches.tsx';

const ROWS: { label: string; value: (side: VersusSide) => number | null; show: (side: VersusSide) => string }[] = [
  { label: 'ACS', value: (s) => s.acs, show: (s) => fixed(s.acs) },
  { label: 'K/D', value: (s) => s.kd, show: (s) => fixed(s.kd, 2) },
  { label: 'Damage per round', value: (s) => s.adr, show: (s) => fixed(s.adr) },
  { label: 'MVPs', value: (s) => s.mvps, show: (s) => String(s.mvps) },
  { label: 'Clutches', value: (s) => s.clutches, show: (s) => fixed(s.clutches) },
];

/** Two people's record with and against each other. */
export function VersusPage() {
  const params = useParams();
  const me = useMe();
  const navigate = useNavigate();
  const players = useStore((s) => s.players);
  const change = useStore((s) => s.match?.seq);
  const [a, b] = [params.a ?? me.id, params.b ?? null];
  const { data, error } = useApi<Versus>(b ? `/versus/${a}/${b}` : null, change);
  const [first, second] = [players.get(a), players.get(b ?? '')];
  useTitle(first && second ? `${first.name} and ${second.name}` : 'Head to head');
  if (error) return <Notice title="Can't compare them" action={<Link className="btn btn-primary" to="/versus">Start over</Link>}>{error}</Notice>;
  if (!first || (b && !second)) return <Navigate to="/versus" replace />;

  const against = data?.against;
  const played = against ? against[0].wins + against[1].wins : 0;
  const go = (side: TeamIndex, id: string) => navigate(side === 0 ? `/versus/${id}${b ? `/${b}` : ''}` : `/versus/${a}/${id}`);
  const half = (side: TeamIndex, player: PlayerCard | undefined, other: string | null) => (
    <div className={`result-side t${side}`}>
      <AgentArt agent={player?.agent} className={side === 0 ? 'art-left' : 'art-right'} />
      <Picker side={side} value={player?.id ?? ''} without={other} onChange={(id) => go(side, id)} />
      <BigName as="h2" name={player?.name ?? 'Who?'}>{player ? <Link to={`/players/${player.id}`}>{player.name}</Link> : 'Who?'}</BigName>
      {against && <p className="num">{against[side].wins}</p>}
    </div>
  );

  return (
    <div className="match-page versus">
      <section className="result" aria-label="Wins against each other">
        {half(0, first, b)}
        {half(1, second, a)}
      </section>
      <div className="page">
        {!b && <p className="versus-line">Pick someone to compare {first.id === me.id ? 'yourself' : first.name} with.</p>}
        {data && second && (
          <>
            <p className="versus-line">
              {played === 0 ? "They haven't played against each other yet." : `${played} ${played === 1 ? 'game' : 'games'} against each other.`}{' '}
              {data.together.games > 0 && <>On the same team they've won <strong>{data.together.wins} of {data.together.games}</strong>.</>}
            </p>
            {against && against[0].kills !== null && <DuelBar names={[first.name, second.name]} kills={[against[0].kills, against[1].kills!]} />}
            {against && against[0].acs !== null && (
              <table className="versus-stats">
                <caption className="muted">In games against each other</caption>
                <thead className="sr"><tr><th scope="col">{first.name}</th><th scope="col">Stat</th><th scope="col">{second.name}</th></tr></thead>
                <tbody>
                  {ROWS.filter(({ value }) => value(against[0]) !== null).map(({ label, value, show }) => {
                    const [x, y] = [value(against[0]) ?? 0, value(against[1]) ?? 0];
                    return (
                      <tr key={label}>
                        <td className={`num ${x > y ? 'better' : ''}`}>{show(against[0])}</td>
                        <th scope="row">{label}</th>
                        <td className={`num ${y > x ? 'better' : ''}`}>{show(against[1])}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {data.matches.length > 0 && (
              <section>
                <header className="section-head"><h2>Games with both</h2></header>
                <MatchList matches={data.matches} viewer={first.id} />
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Picker({ side, value, without, onChange }: { side: TeamIndex; value: string; without: string | null; onChange: (id: string) => void }) {
  const players = useStore((s) => s.players);
  const list = [...players.values()].filter((p) => p.id !== without && (plays(p) || p.id === value)).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <select className="versus-pick" aria-label={side === 0 ? 'First player' : 'Second player'} value={value} onChange={(event) => event.target.value && onChange(event.target.value)}>
      <option value="">Pick a player</option>
      {list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
}
