import { Link, useSearchParams } from 'react-router';
import { plays } from '../../../server/core/lobby.ts';
import type { PlayerCard, Role } from '../../../shared/types.ts';
import { useTitle } from '../lib.ts';
import { useStore } from '../store.ts';
import { PlayerTile, ROLES, Segmented } from '../ui.tsx';

const FILTERS = [{ value: 'all' as const, label: 'Everyone' }, ...ROLES.map((role) => ({ value: role, label: role }))];

/** Someone without any roles yet plays anything, so they fit everywhere. */
const fits = (player: PlayerCard, role: Role) => player.roles.length === 0 || player.roles.includes(role);

/** Everyone who plays here, also before their first 10-man. */
export function Roster() {
  useTitle('Roster');
  const players = useStore((s) => s.players);
  // In the address, so going back from a profile keeps the filter.
  const [params, setParams] = useSearchParams();
  const role = ROLES.find((r) => r === params.get('role'));
  const everyone = [...players.values()].filter(plays).sort((a, b) => a.name.localeCompare(b.name));
  const shown = role ? everyone.filter((player) => fits(player, role)) : everyone;

  return (
    <div className="page">
      <h1 className="page-title">Roster</h1>
      <header className="roster-head">
        <Segmented label="Role" options={FILTERS} value={role ?? 'all'} onChange={(value) => setParams(value === 'all' ? {} : { role: value }, { replace: true })} />
        <p className="muted">{shown.length} {shown.length === 1 ? 'player' : 'players'}</p>
      </header>
      {shown.length === 0 ? (
        <p className="empty">{role ? `Nobody plays ${role.toLowerCase()} yet.` : 'Nobody yet. People show up here once they link a Riot ID or play a 10-man.'}</p>
      ) : (
        <ul className="slots roster">
          {shown.map((player) => (
            <li key={player.id}>
              <Link className="slot" to={`/players/${player.id}`}>
                <PlayerTile player={player} role={player.roles.join(', ') || 'Plays anything'}>
                  {player.inVoice && <span className="tag">In voice</span>}
                </PlayerTile>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
