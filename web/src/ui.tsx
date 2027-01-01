import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode, type Ref } from 'react';
import { Link } from 'react-router';
import type { PlayerCard, Role } from '../../shared/types.ts';
import { useGameArt, useStore } from './store.ts';
import { signed, useNow } from './lib.ts';

export const ROLES: Role[] = ['Duelist', 'Initiator', 'Controller', 'Sentinel'];

type Tone = 'primary' | 'plain' | 'danger';

export function Button({ tone = 'plain', className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone }) {
  return <button type="button" {...props} className={`btn btn-${tone} ${className}`} />;
}

/** Asks once more before doing something that can't be taken back. */
export function ConfirmButton({ children, confirm, onConfirm, tone = 'plain' }: { children: ReactNode; confirm: string; onConfirm: () => void; tone?: Tone }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), 4000);
    return () => clearTimeout(timer);
  }, [asking]);
  return (
    <Button tone={asking ? 'danger' : tone} onClick={() => (asking ? (setAsking(false), onConfirm()) : setAsking(true))}>
      {asking ? confirm : children}
    </Button>
  );
}

/** Their Discord picture. Without one, the agent they play most, then their initial. */
export function Avatar({ player, size = 32 }: { player: Pick<PlayerCard, 'name' | 'avatar'> & { agent?: string | null }; size?: number }) {
  const style = { '--size': `${size}px` } as CSSProperties;
  const agent = useGameArt().agent(player.agent);
  const src = player.avatar ?? (agent && `/media/agents/${agent.id}/icon.webp`);
  return src ? (
    <img className="avatar" style={style} src={src} alt="" loading="lazy" />
  ) : (
    <span className="avatar avatar-letter" style={style} aria-hidden="true">
      {player.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** Large agent art. Falls back to nothing, so layouts must work without it. */
/** A name as big as its styles say, or smaller if it needs that to stay on one line. Only names that would get smaller than `min` wrap. */
export function BigName({ as: Tag, name, min = 24, children = name }: { as: 'h1' | 'h2' | 'strong'; name: string; min?: number; children?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const text = document.createRange();
    let width = -1;
    const fit = () => {
      width = box.clientWidth;
      Object.assign(box.style, { fontSize: '', lineHeight: '', whiteSpace: 'nowrap' });
      const full = parseFloat(getComputedStyle(box).fontSize);
      text.selectNodeContents(box);
      const needed = text.getBoundingClientRect().width;
      if (width === 0 || needed <= width) return;
      const size = Math.floor((full * (width - 1)) / needed);
      box.style.fontSize = `${Math.max(size, Math.min(min, full))}px`;
      if (size < min) Object.assign(box.style, { whiteSpace: 'normal', lineHeight: '1' });
    };
    fit();
    const observer = new ResizeObserver(() => box.clientWidth !== width && fit());
    observer.observe(box);
    document.fonts.addEventListener('loadingdone', fit);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener('loadingdone', fit);
    };
  }, [name, min]);
  return <Tag ref={ref as Ref<never>} className="big-name">{children}</Tag>;
}

export function AgentArt({ agent, className = '' }: { agent: string | null | undefined; className?: string }) {
  const info = useGameArt().agent(agent);
  if (!info) return null;
  return <img key={info.id} className={`agent-art ${className}`} src={`/media/agents/${info.id}/portrait.webp`} alt="" />;
}

export function AgentIcon({ agent }: { agent: string | null }) {
  const info = useGameArt().agent(agent);
  if (!info) return <span className="agent-icon" />;
  return <img className="agent-icon" src={`/media/agents/${info.id}/icon.webp`} alt={info.name} title={info.name} loading="lazy" />;
}

export function RankIcon({ player, size = 24 }: { player: Pick<PlayerCard, 'riot'>; size?: number }) {
  if (!player.riot) return null;
  const { tier, tierName } = player.riot;
  return <img className="rank-icon" width={size} height={size} src={`/media/ranks/${tier}/icon.webp`} alt={tierName} title={tierName} />;
}

export function MapArt({ map, kind = 'splash', className = '' }: { map: string | null; kind?: 'splash' | 'list'; className?: string }) {
  const url = useGameArt().mapUrl(map, kind);
  return url ? <img className={`map-art ${className}`} src={url} alt="" /> : null;
}

/** The last five results, newest on the right: solid for a win, outlined for a loss. */
export function Form({ results }: { results: boolean[] }) {
  if (results.length === 0) return <span className="muted">–</span>;
  const label = results.map((won) => (won ? 'won' : 'lost')).join(', ');
  return (
    <span className="form" role="img" aria-label={`Last ${results.length}, oldest first: ${label}`} title={`Newest on the right: ${label}`}>
      {results.map((won, i) => (
        <i key={i} className={won ? 'won' : 'lost'} />
      ))}
    </span>
  );
}

export function Delta({ value }: { value: number }) {
  return <span className={`delta ${value > 0 ? 'up' : value < 0 ? 'down' : ''}`}>{signed(value)}</span>;
}

export function PlayerLink({ id, name, children }: { id: string; name?: string; children?: ReactNode }) {
  return (
    <Link className="player-link" to={`/players/${id}`}>
      {children ?? name}
    </Link>
  );
}

/** Seconds left and a bar that runs out. */
export function Clock({ deadline, total }: { deadline: number | null; total: number }) {
  const now = useNow(deadline !== null);
  if (deadline === null) return null;
  const left = Math.max(0, deadline - now);
  const seconds = Math.ceil(left / 1000);
  return (
    <div className={`clock ${seconds <= 5 ? 'clock-low' : ''}`} role="timer">
      <span className="clock-digits">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </span>
      <span className="clock-track">
        <span className="clock-bar" style={{ transform: `scaleX(${Math.min(1, left / total)})` }} />
      </span>
    </div>
  );
}

/** Somebody's agent, name, role and Elo, for inside a `.slot`. The children are its tags. */
export function PlayerTile({ player, role, children }: { player: PlayerCard; role: string; children?: ReactNode }) {
  return (
    <>
      <AgentArt agent={player.agent} />
      {!player.agent && <Avatar player={player} size={72} />}
      <span className="slot-tags">{children}</span>
      <span className="slot-name">
        <span className="slot-who">
          <BigName as="strong" name={player.name} min={18} />
          <span className="position">{role}</span>
        </span>
        <span className="slot-elo">
          <RankIcon player={player} size={20} />
          {player.elo}
        </span>
      </span>
    </>
  );
}

export function Segmented<T extends string>({ label, options, value, onChange }: { label: string; options: { value: T; label: string }[]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Toast() {
  const toast = useStore((s) => s.toast);
  const hush = useStore((s) => s.hush);
  return (
    <div className="toast-area" role="status" aria-live="polite">
      {toast && (
        <button key={toast.id} type="button" className="toast" onClick={hush}>
          {toast.text}
        </button>
      )}
    </div>
  );
}

export function Notice({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <section className="notice">
      <h1>{title}</h1>
      {children && <p>{children}</p>}
      {action}
    </section>
  );
}

/** Whatever was there before the latest change; used to spot what just happened. */
export function usePrevious<T>(value: T): T | undefined {
  const ref = useRef<{ now: T; before: T | undefined }>({ now: value, before: undefined });
  if (ref.current.now !== value) ref.current = { now: value, before: ref.current.now };
  return ref.current.before;
}
