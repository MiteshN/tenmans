import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Lobby, PlayerCard, Role } from '../../shared/types.ts';
import { useStore } from './store.ts';
import { AgentIcon, RankIcon } from './ui.tsx';

const GAP = 8;
const HOVER_MS = 90;

/** "Duelist", or what to say when we know nothing yet. */
export const positionOf = (player: PlayerCard) => player.position ?? 'Plays anything';

/** Where someone's agent numbers come from, such as "Ranked, V26 Act VI". */
function playedLabel({ queue, act, games }: NonNullable<PlayerCard['played']>): string {
  const name = queue === 'ranked' ? 'Ranked' : 'Unrated';
  return act ? `${name}, ${act}` : `Last ${games} ${name.toLowerCase()} ${games === 1 ? 'game' : 'games'}`;
}

/**
 * Shows who a player likes to play with and what they play, on hover, keyboard focus or tap.
 * The card only repeats what's on their profile, so nothing is lost if it can't be opened.
 */
export function Peek({ player, lobby, className = '', children }: { player: PlayerCard; lobby: Lobby; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();
  const close = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => !host.current?.contains(event.target as Node) && close();
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && close();
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('scroll', close, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('scroll', close);
    };
  }, [open]);

  return (
    <div
      ref={host}
      className={`peek-host ${className}`}
      tabIndex={0}
      aria-describedby={open ? id : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') timer.current = setTimeout(() => setOpen(true), HOVER_MS);
      }}
      onPointerLeave={(event) => event.pointerType === 'mouse' && close()}
      // A finished tap; scrolling with a finger never gets here. Buttons inside keep doing their own thing.
      onPointerUp={(event) => {
        if (event.pointerType !== 'mouse' && !(event.target as Element).closest('button, a')) setOpen(true);
      }}
      onFocus={(event) => event.target.matches(':focus-visible') && setOpen(true)}
      onBlur={close}
    >
      {children}
      {open && createPortal(<PeekCard id={id} player={player} lobby={lobby} anchor={host.current!} />, document.body)}
    </div>
  );
}

function PeekCard({ id, player, lobby, anchor }: { id: string; player: PlayerCard; lobby: Lobby; anchor: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  // Below the player if it fits, else above, and never off the screen.
  useLayoutEffect(() => {
    const card = ref.current!;
    const box = anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = card;
    const screen = document.documentElement;
    const below = box.bottom + GAP;
    const above = box.top - GAP - height;
    const top = below + height <= screen.clientHeight - GAP ? below : above >= GAP ? above : screen.clientHeight - height - GAP;
    card.style.top = `${Math.max(GAP, top)}px`;
    card.style.left = `${Math.max(GAP, Math.min(box.left, screen.clientWidth - width - GAP))}px`;
  });
  const extra = player.roles.filter((role: Role) => role !== player.position);
  return (
    <div ref={ref} id={id} className="peek" role="tooltip">
      <header>
        <div>
          <strong>{player.name}</strong>
          <p>{positionOf(player)}{extra.length > 0 && <span className="muted">, also {extra.join(', ')}</span>}</p>
        </div>
        <RankIcon player={player} size={36} />
      </header>
      <dl className="peek-wishes">
        <Wish label="Prefers" id={player.prefer} lobby={lobby} />
        <Wish label="Avoids" id={player.avoid} lobby={lobby} />
      </dl>
      {player.played && (
        <section>
          <h3>{playedLabel(player.played)}</h3>
          <ul>
            {player.played.agents.map((a) => (
              <PeekAgent key={a.agent} agent={a.agent} games={a.games} note={`${Math.round((a.wins / a.games) * 100)}% won`} />
            ))}
          </ul>
        </section>
      )}
      {player.customAgents.length > 0 && (
        <section>
          <h3>10-mans</h3>
          <ul>{player.customAgents.map((a) => <PeekAgent key={a.agent} agent={a.agent} games={a.games} />)}</ul>
        </section>
      )}
    </div>
  );
}

function PeekAgent({ agent, games, note }: { agent: string; games: number; note?: string }) {
  const name = useStore((s) => s.boot?.agents.find((a) => a.id === agent)?.name);
  return (
    <li>
      <AgentIcon agent={agent} />
      <span>{name}</span>
      <span className="num muted">{games} {games === 1 ? 'game' : 'games'}{note && `, ${note}`}</span>
    </li>
  );
}

/** Who they picked, and which team that person is on by now. */
function Wish({ label, id, lobby }: { label: string; id: string | null; lobby: Lobby }) {
  const players = useStore((s) => s.players);
  const other = id ? players.get(id) : undefined;
  const team = id ? lobby.teams.findIndex((members) => members.includes(id)) : -1;
  const captain = team >= 0 ? players.get(lobby.captains?.[team] ?? '') : undefined;
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {other ? <strong>{other.name}</strong> : <span className="muted">Nobody</span>}
        {other && team >= 0 && <span className={`peek-team t${team}`}>{captain && captain.id !== other.id ? `On ${captain.name}'s team` : 'Captain'}</span>}
        {other && !lobby.members.includes(other.id) && <span className="muted">Not playing</span>}
      </dd>
    </div>
  );
}
