import { Link } from 'react-router';
import type { Award } from '../../shared/types.ts';
import { useStore } from './store.ts';
import { AgentArt, BigName, MapArt } from './ui.tsx';

/** What stood out, side by side like the map bans. */
export function Awards({ awards }: { awards: Award[] }) {
  const players = useStore((s) => s.players);
  return (
    <ul className={`awards ${awards.length > 5 ? 'awards-many' : ''}`}>
      {awards.map(({ kind, title, playerId, rivalId, value, note, matchId, map }) => {
        const player = playerId ? players.get(playerId) : undefined;
        return (
          <li key={kind} className={`award award-${kind}`}>
            <Link to={rivalId ? `/versus/${playerId}/${rivalId}` : matchId !== null ? `/matches/${matchId}` : `/players/${playerId}`}>
              {player ? <AgentArt agent={player.agent} /> : <MapArt map={map} />}
              <small>{title}</small>
              <span className="award-body">
                <BigName as="strong" name={player?.name ?? value} />
                {player && <span className="num">{value}</span>}
                <span>{note}</span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
