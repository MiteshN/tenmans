import { useEffect, useRef, useState } from 'react';
import type { PlayerCard, TeamIndex } from '../../shared/types.ts';
import { Avatar, Button } from './ui.tsx';

export type SwapChoice = { player: Pick<PlayerCard, 'id' | 'name' | 'avatar'> & { agent?: string | null; elo?: number }; team: TeamIndex | null; note: string };

/** Picks who goes and who takes their place. `onSwap` says whether it worked. */
export function SwapDialog({ title, labels, leaving, coming, empty, onSwap, onClose }: {
  title: string;
  labels: [string, string];
  leaving: SwapChoice[];
  coming: SwapChoice[];
  empty: string;
  onSwap: (out: string, incoming: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [out, setOut] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<string | null>(null);
  const name = (list: SwapChoice[], id: string | null) => list.find((choice) => choice.player.id === id)?.player.name;
  const [from, to] = [name(leaving, out), name(coming, incoming)];
  useEffect(() => ref.current!.showModal(), []);
  const swap = async () => {
    if (await onSwap(out!, incoming!)) ref.current?.close();
  };
  return (
    // A click on the dialog itself is a click next to what's in it.
    <dialog ref={ref} className="swap" aria-label={title} onClose={onClose} onClick={(event) => event.target === ref.current && ref.current.close()}>
      <div className="swap-body">
        <h2>{title}</h2>
        <div className="swap-lists">
          <Choices name="out" label={labels[0]} choices={leaving} value={out} onChange={setOut} />
          {coming.length > 0 ? <Choices name="in" label={labels[1]} choices={coming} value={incoming} onChange={setIncoming} /> : <p className="muted">{empty}</p>}
        </div>
        <div className="actions">
          <Button tone="primary" className="btn-big" disabled={!from || !to} onClick={swap}>{from && to ? `${to} for ${from}` : 'Pick both'}</Button>
          <Button className="btn-big" onClick={() => ref.current!.close()}>Never mind</Button>
        </div>
      </div>
    </dialog>
  );
}

function Choices({ name, label, choices, value, onChange }: { name: string; label: string; choices: SwapChoice[]; value: string | null; onChange: (id: string) => void }) {
  return (
    <fieldset>
      <legend>{label}</legend>
      <div className="swap-list">
        {choices.map(({ player, team, note }) => (
          <label key={player.id} className={`swap-choice ${team === null ? '' : `swap-${team}`}`}>
            <input type="radio" name={name} checked={value === player.id} onChange={() => onChange(player.id)} />
            <Avatar player={player} size={32} />
            <strong>{player.name}</strong>
            <span>{note}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
