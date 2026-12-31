import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useNavigate } from 'react-router';
import type { Profile } from '../../shared/types.ts';
import { nightOf, signed } from './lib.ts';

const HEIGHT = 260;
const PAD = { top: 24, right: 56, bottom: 12, left: 44 };

function niceTicks(min: number, max: number): number[] {
  const step = [20, 25, 50, 100, 200, 250, 500].find((s) => (max - min) / s <= 4) ?? 1000;
  const ticks = [];
  for (let t = Math.ceil(min / step) * step; t <= max; t += step) ticks.push(t);
  return ticks;
}

/** Elo after every game. Games are evenly spaced, because they come in bunches. */
export function EloChart({ history }: { history: Profile['history'] }) {
  const box = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const first = history[0]!;
  // Start from the rating before the first game, so that game shows as a move too.
  const values = [first.elo - first.delta, ...history.map((point) => point.elo)];
  const low = Math.min(...values);
  const high = Math.max(...values);
  const margin = Math.max(15, (high - low) * 0.12);
  const x = (i: number) => PAD.left + (i / (values.length - 1)) * (width - PAD.left - PAD.right);
  const y = (elo: number) => PAD.top + ((high + margin - elo) / (high - low + margin * 2)) * (HEIGHT - PAD.top - PAD.bottom);
  const line = values.map((elo, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(elo).toFixed(1)}`).join('');
  const last = values.length - 1;
  const peak = values.indexOf(high);

  const move = (event: PointerEvent) => {
    const at = event.clientX - box.current!.getBoundingClientRect().left;
    const i = Math.round(((at - PAD.left) / (width - PAD.left - PAD.right)) * last);
    setActive(Math.min(last, Math.max(1, i)));
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      setActive(Math.min(last, Math.max(1, (active ?? last + 1) + (event.key === 'ArrowLeft' ? -1 : 1))));
    } else if (event.key === 'Enter' && active) navigate(`/matches/${history[active - 1]!.matchId}`);
    else if (event.key === 'Escape') setActive(null);
  };
  const point = active === null ? null : history[active - 1]!;

  return (
    <figure className="elo-chart">
      <div ref={box} className="elo-plot" tabIndex={0} role="group" aria-label="Elo after each game. Use the arrow keys to step through games." onPointerMove={move} onPointerLeave={() => setActive(null)} onBlur={() => setActive(null)} onKeyDown={key} onClick={() => point && navigate(`/matches/${point.matchId}`)}>
        {width > 0 && (
          <svg width={width} height={HEIGHT} aria-hidden="true">
            {niceTicks(low - margin, high + margin).map((tick) => (
              <g key={tick}>
                <line className="grid" x1={PAD.left} x2={width - PAD.right} y1={y(tick)} y2={y(tick)} />
                <text className="tick" x={PAD.left - 10} y={y(tick)} dy="0.32em" textAnchor="end">{tick}</text>
              </g>
            ))}
            {point && <line className="cross" x1={x(active!)} x2={x(active!)} y1={PAD.top - 8} y2={HEIGHT - PAD.bottom} />}
            <path className="elo-line" d={line} />
            {high !== values[last] && <text className="label" x={x(peak)} y={y(high) - 10} textAnchor={peak < last * 0.1 ? 'start' : 'middle'}>Peak {high}</text>}
            <circle className="dot" cx={x(last)} cy={y(values[last]!)} r="5" />
            <text className="label label-end" x={x(last) + 12} y={y(values[last]!)} dy="0.35em">{values[last]}</text>
            {point && active !== last && <circle className="dot" cx={x(active!)} cy={y(point.elo)} r="5" />}
          </svg>
        )}
        {point && (
          <div className="tip" role="status" style={{ left: Math.min(Math.max(x(active!), 90), width - 90) }}>
            <strong className="num">{point.elo} <span className={point.won ? 'up' : 'down'}>{signed(point.delta)}</span></strong>
            <span>{point.won ? 'Won' : 'Lost'}{point.map && ` on ${point.map}`}</span>
            <span>{nightOf(point.at)}</span>
          </div>
        )}
      </div>
      <details>
        <summary>Show as a table</summary>
        <table className="table table-small">
          <thead><tr><th scope="col" className="left">When</th><th scope="col" className="left">Map</th><th scope="col">Change</th><th scope="col">Elo</th></tr></thead>
          <tbody>
            {[...history].reverse().map((p) => (
              <tr key={p.matchId}><td className="left">{nightOf(p.at)}</td><td className="left">{p.map ?? '–'}</td><td className="num">{signed(p.delta)}</td><td className="num">{p.elo}</td></tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
