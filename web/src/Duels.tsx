import { Link } from 'react-router';
import type { MatchDetail, MatchLine, TeamIndex } from '../../shared/types.ts';
import { AgentIcon, Avatar } from './ui.tsx';

export const times = (n: number) => (n === 0 ? 'never' : n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** From here on a lead counts as clear, then as one-sided. */
const CLEAR = 3;
const ONE_SIDED = 5;

/** Everyone on one team against everyone on the other. The colour goes to whoever got the better of it. */
export function DuelGrid({ match }: { match: MatchDetail }) {
  if (match.duels.length === 0) return null;
  const kills = (killer: MatchLine, victim: MatchLine) => match.duels.find((duel) => duel.killer === killer.playerId && duel.victim === victim.playerId)?.kills ?? 0;
  const side = (team: TeamIndex) => match.lines.filter((line) => line.team === team);
  const who = (line: MatchLine) => <>{line.agent ? <AgentIcon agent={line.agent} /> : <Avatar player={line} size={34} />}<span>{line.name}</span></>;
  return (
    <section className="duels">
      <header className="section-head">
        <h2>Who killed who</h2>
        <p className="muted">The first number is kills by the player on the left.</p>
      </header>
      <table>
        <thead>
          <tr>
            <td />
            {side(1).map((line) => <th key={line.playerId} scope="col">{who(line)}</th>)}
          </tr>
        </thead>
        <tbody>
          {side(0).map((left) => (
            <tr key={left.playerId}>
              <th scope="row">{who(left)}</th>
              {side(1).map((right) => {
                const [x, y] = [kills(left, right), kills(right, left)];
                const lead = Math.abs(x - y);
                const level = lead >= ONE_SIDED ? 3 : lead >= CLEAR ? 2 : lead > 0 ? 1 : 0;
                return (
                  <td key={right.playerId}>
                    <Link
                      to={`/versus/${left.playerId}/${right.playerId}`}
                      className={`num duel-${level} ${x > y ? 'to-0' : 'to-1'}`}
                      aria-label={`${left.name} killed ${right.name} ${times(x)}, ${right.name} killed ${left.name} ${times(y)}`}
                    >
                      <span className={x > y ? 'ahead' : ''}>{x}</span><span className={y > x ? 'ahead' : ''}>{y}</span>
                    </Link>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Two people's kills on each other, as one bar. */
export function DuelBar({ names: [a, b], kills: [x, y] }: { names: [string, string]; kills: [number, number] }) {
  if (x + y === 0) return null;
  return (
    <section className="duel-bar">
      <div className="odds" aria-hidden="true">
        {x > 0 && <span className="t0 num" style={{ flexGrow: x }}>{x}</span>}
        {y > 0 && <span className="t1 num" style={{ flexGrow: y }}>{y}</span>}
      </div>
      <p><strong>{a}</strong> killed {b} {times(x)}. <strong>{b}</strong> killed {a} {times(y)}.</p>
    </section>
  );
}
