import { useState } from 'react';
import { Navigate } from 'react-router';
import { api, attempt, useTitle } from '../lib.ts';
import { useBoot } from '../store.ts';
import { Button, MapArt } from '../ui.tsx';

const SOURCES = {
  live: 'Following the competitive map pool. It updates by itself when Riot rotates maps.',
  manual: "You've picked these maps yourself. They stay until you change them.",
  fallback: "Can't read the live map pool right now, so this is the last known one.",
};

export function Settings() {
  useTitle('Settings');
  const boot = useBoot();
  const [draft, setDraft] = useState<string[] | null>(null);
  if (!boot.me.admin) return <Navigate to="/" replace />;
  const pool = draft ?? boot.mapPool;
  const toggle = (map: string) => setDraft(pool.includes(map) ? pool.filter((m) => m !== map) : [...pool, map]);
  const save = async (maps: string[] | null) => {
    if (await attempt(api('/admin/pool', { method: 'PUT', body: { maps } }))) setDraft(null);
  };
  return (
    <div className="page settings">
      <h1 className="page-title">Settings</h1>
      <section>
        <header className="section-head"><h2>Map pool</h2></header>
        <p className="muted">{draft ? `${pool.length} maps picked. Bans go until one is left.` : SOURCES[boot.mapPoolSource]}</p>
        <ul className="map-picker">
          {boot.maps.map((map) => (
            <li key={map.id}>
              <button type="button" aria-pressed={pool.includes(map.name)} onClick={() => toggle(map.name)}>
                <MapArt map={map.name} kind="list" />
                <span>{map.name}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="actions">
          {draft && <Button tone="primary" disabled={pool.length === 0} onClick={() => save(pool)}>Use these maps</Button>}
          {draft && <Button onClick={() => setDraft(null)}>Undo changes</Button>}
          {!draft && boot.mapPoolSource === 'manual' && <Button onClick={() => save(null)}>Follow the live pool again</Button>}
        </div>
      </section>
    </div>
  );
}
