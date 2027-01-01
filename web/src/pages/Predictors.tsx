import { Link } from 'react-router';
import type { Predictor } from '../../../shared/types.ts';
import { LEAST_POINTS, START_POINTS } from '../../../server/core/bets.ts';
import { percent, useApi, whole } from '../lib.ts';
import { useMe, useStore } from '../store.ts';
import { AgentArt, Avatar, BigName } from '../ui.tsx';

/** Who calls the winners best. Lives on the ladder page. */
export function Predictors({ tabs }: { tabs: React.ReactNode }) {
  const me = useMe();
  const players = useStore((s) => s.players);
  const change = useStore((s) => s.match?.seq);
  const live = useStore((s) => s.predictions);
  const { data } = useApi<{ board: Predictor[]; mine: { points: number } }>('/predictions', change, live);
  const rows = (data?.board ?? []).filter((row) => players.has(row.playerId));
  const leader = rows[0];
  const card = leader && players.get(leader.playerId);
  return (
    <div className="page ladder">
      <header className="ladder-top">
        <div className="ladder-title">
          <h1>Ladder</h1>
          {tabs}
          <p className="muted">
            Not playing? Predict the winner in the first five minutes of a game, here or in Discord. Underdogs pay more. Everyone starts with {whole(START_POINTS)} made-up points, and nobody drops below {LEAST_POINTS}.
          </p>
        </div>
        {leader && card && (
          <Link className="leader" to={`/players/${card.id}`}>
            <AgentArt agent={card.agent} />
            <span className="leader-text"><small>Calls it best</small><BigName as="strong" name={card.name} /><span className="num">{whole(leader.points)} points</span></span>
          </Link>
        )}
      </header>
      {data && rows.length === 0 ? <p className="empty">Nobody has predicted a game yet.</p> : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col"><span className="sr">Place</span></th><th scope="col" className="left">Player</th><th scope="col">Points</th><th scope="col">Right</th><th scope="col">Wrong</th><th scope="col">Hit rate</th><th scope="col">On live games</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => {
                const player = players.get(row.playerId)!;
                return (
                  <tr key={row.playerId} className={row.playerId === me.id ? 'is-me' : ''}>
                    <td className="place num">{i + 1}</td>
                    <th scope="row" className="left"><Link className="who" to={`/players/${player.id}`}><Avatar player={player} size={34} /><strong>{player.name}</strong></Link></th>
                    <td className="num active">{whole(row.points)}</td>
                    <td className="num">{row.right}</td>
                    <td className="num">{row.wrong}</td>
                    <td className="num">{percent(row.right, row.right + row.wrong)}</td>
                    <td className="num">{row.riding > 0 ? whole(row.riding) : '–'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
