import { useState, type FormEvent } from 'react';
import type { Role } from '../../../shared/types.ts';
import { api, useTitle } from '../lib.ts';
import { useBoot, usePlayer, useStore } from '../store.ts';
import { Button, RankIcon } from '../ui.tsx';

export const ROLES: Role[] = ['Duelist', 'Initiator', 'Controller', 'Sentinel'];

export function RolePicker({ roles, onChange }: { roles: Role[]; onChange: (roles: Role[]) => void }) {
  return (
    <div className="chips" role="group" aria-label="Roles you play">
      {ROLES.map((role) => {
        const on = roles.includes(role);
        return (
          <button key={role} type="button" className="chip" aria-pressed={on} onClick={() => onChange(on ? roles.filter((r) => r !== role) : [...roles, role])}>
            {role}
          </button>
        );
      })}
    </div>
  );
}

/** Links a Riot ID. Used on first login and from your own profile. */
export function RiotForm({ onLinked, submit = 'Find my rank' }: { onLinked: () => void; submit?: string }) {
  const [riotId, setRiotId] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      await api('/me/riot', { body: { riotId } });
      onLinked();
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="riot-form" onSubmit={send}>
      <label htmlFor="riot-id">Riot ID</label>
      <div className="riot-row">
        <input id="riot-id" value={riotId} onChange={(e) => setRiotId(e.target.value)} placeholder="Name#TAG" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={24} required aria-describedby={problem ? 'riot-problem' : undefined} aria-invalid={problem !== null} />
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Looking you up…' : submit}</button>
      </div>
      {problem && <p id="riot-problem" className="problem" role="alert">{problem}</p>}
    </form>
  );
}

export function Onboarding() {
  useTitle('Welcome');
  const { me } = useBoot();
  const load = useStore((s) => s.load);
  const player = usePlayer(me.id);
  const [roles, setRoles] = useState<Role[]>([]);
  const [linked, setLinked] = useState(false);

  const finish = async () => {
    await api('/me', { method: 'PATCH', body: { roles } }).catch(() => {});
    await load();
  };
  const skip = () => {
    sessionStorage.setItem('skip-riot', '1');
    void load();
  };

  return (
    <main className="onboarding">
      {linked && player?.riot ? (
        <section>
          <div className="found">
            <RankIcon player={player} size={112} />
            <div>
              <h1>{player.riot.tierName}</h1>
              <p>
                {player.riot.handle}, peak {player.riot.peakTierName}. You start at <strong>{player.elo} Elo</strong>, and your first eight games move it faster.
              </p>
            </div>
          </div>
          <h2>What do you play?</h2>
          <p>Teams get balanced so one side isn't left without a controller. Pick as many as you like.</p>
          <RolePicker roles={roles} onChange={setRoles} />
          <Button tone="primary" className="btn-big" onClick={finish}>{roles.length > 0 ? 'Done' : 'I play anything'}</Button>
        </section>
      ) : (
        <section>
          <h1>Hey {me.name}. Who are you in Valorant?</h1>
          <p>Your rank sets your starting Elo, and it's how your scoreboards get matched to you after a game.</p>
          <RiotForm onLinked={() => setLinked(true)} />
          <button type="button" className="text-button" onClick={skip}>Do this later</button>
        </section>
      )}
    </main>
  );
}
