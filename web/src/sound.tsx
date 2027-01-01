import { useEffect, useRef, useState } from 'react';
import { turnOf } from '../../server/core/lobby.ts';
import { useBoot, useStore } from './store.ts';
import { Button } from './ui.tsx';

const HURRY_MS = 10_000;

let context: AudioContext | null = null;
const muted = () => localStorage.getItem('sound') === 'off';

/** Browsers only play sound once someone has clicked or typed on the page. */
function unlock() {
  context ??= new AudioContext();
  if (context.state === 'suspended') void context.resume();
}

/** Two notes up for "your turn", the same one twice for "hurry up". */
function play(kind: 'turn' | 'hurry') {
  if (muted() || context?.state !== 'running') return;
  const notes = kind === 'turn' ? [587.33, 880] : [880, 880];
  notes.forEach((pitch, i) => {
    const start = context!.currentTime + i * 0.16;
    const tone = context!.createOscillator();
    const volume = context!.createGain();
    tone.type = 'triangle';
    tone.frequency.value = pitch;
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(0.22, start + 0.01);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.4);
    tone.connect(volume).connect(context!.destination);
    tone.start(start);
    tone.stop(start + 0.42);
  });
  if (kind === 'turn') navigator.vibrate?.(150);
}

/** Lets a captain know it's their turn, on any page and in a tab behind others. */
export function TurnAlert() {
  const { me } = useBoot();
  const lobby = useStore((s) => s.lobbies.find((l) => {
    const turn = turnOf(l);
    return turn !== null && l.captains?.[turn] === me.id;
  }));
  // Two picks in a row are one turn.
  const turn = lobby ? `${lobby.id} ${lobby.status}` : null;
  const last = useRef<string | null>(null);

  useEffect(() => {
    for (const event of ['pointerdown', 'keydown']) window.addEventListener(event, unlock);
    return () => {
      for (const event of ['pointerdown', 'keydown']) window.removeEventListener(event, unlock);
    };
  }, []);
  useEffect(() => {
    if (turn !== null && turn !== last.current) play('turn');
    last.current = turn;
  }, [turn]);
  useEffect(() => {
    if (!lobby?.deadline) return;
    const wait = lobby.deadline - HURRY_MS - (Date.now() + useStore.getState().clockOffset);
    if (wait <= 0) return;
    const timer = setTimeout(() => play('hurry'), wait);
    return () => clearTimeout(timer);
  }, [lobby?.deadline]);
  return null;
}

export function SoundToggle() {
  const [off, setOff] = useState(muted);
  const toggle = () => {
    localStorage.setItem('sound', off ? 'on' : 'off');
    setOff(!off);
    unlock();
    if (off) play('turn');
  };
  return <Button className="sound" aria-pressed={!off} onClick={toggle}>{off ? 'Turn sound: off' : 'Turn sound: on'}</Button>;
}
