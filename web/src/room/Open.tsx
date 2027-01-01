import type { BestOf, CaptainMethod, LobbySettings, MapMethod, Mode } from '../../../shared/types.ts';
import { LOBBY_SIZE, plays, starters, winsNeeded } from '../../../server/core/lobby.ts';
import { api, attempt } from '../lib.ts';
import { Peek, positionOf } from '../Peek.tsx';
import { useMe, usePlayer, useStore } from '../store.ts';
import { AgentArt, Avatar, BigName, Button, RankIcon, Segmented } from '../ui.tsx';
import type { RoomProps } from './Room.tsx';

export const MODES: { value: Mode; label: string }[] = [
  { value: 'captains', label: 'Captains draft' },
  { value: 'balanced', label: 'Auto-balance' },
];
const CAPTAINS: { value: CaptainMethod; label: string }[] = [
  { value: 'top', label: 'Top two Elo' },
  { value: 'volunteer', label: 'Volunteers' },
  { value: 'random', label: 'Random' },
];
const MAPS: { value: MapMethod; label: string }[] = [
  { value: 'veto', label: 'Captains choose' },
  { value: 'random', label: 'Random' },
];
export const FORMATS = [
  { value: '1', label: 'One map' },
  { value: '3', label: 'Best of 3' },
  { value: '5', label: 'Best of 5' },
] as const;
const TIMERS = ['15', '30', '45', '60'].map((value) => ({ value, label: `${value}s` }));

export function OpenRoom({ lobby, act, isHost }: RoomProps) {
  const me = useMe();
  const players = useStore((s) => s.players);
  const inside = lobby.members.includes(me.id);
  const playing = starters(lobby);
  const subs = lobby.members.slice(LOBBY_SIZE);
  const missing = LOBBY_SIZE - playing.length;
  const volunteering = lobby.volunteers.includes(me.id);
  const voiceWaiting = [...players.values()].filter((p) => p.inVoice && plays(p) && !lobby.members.includes(p.id)).length;
  const { settings } = lobby;
  const set = (change: Partial<typeof settings>) => void act({ type: 'settings', settings: change });
  const fill = async () => {
    const result = await attempt(api<{ joined: number }>(`/lobbies/${lobby.id}/fill`, { method: 'POST' }));
    if (result?.joined === 0) useStore.getState().say('Every player in voice is already in a lobby.');
  };
  const call = async () => {
    const result = await attempt(api<{ tagged: number }>(`/lobbies/${lobby.id}/call`, { method: 'POST' }));
    if (result) useStore.getState().say(result.tagged > 0 ? `Asked in Discord, and tagged ${result.tagged} ${result.tagged === 1 ? 'person' : 'people'}.` : 'Asked in Discord. Nobody has tags turned on yet, so nobody got a notification.');
  };

  return (
    <div className="open">
      <header className="open-head">
        <p className="count" aria-live="polite">
          <strong>{playing.length}</strong>
          <span>of 10</span>
        </p>
        <div>
          <h1>{missing > 0 ? (missing === 1 ? 'One more' : `${missing} more to go`) : 'Ready to go'}</h1>
          <div className="actions">
            {!inside && <Button tone="primary" className="btn-big" onClick={() => act({ type: 'join' })}>{missing > 0 ? 'Join' : 'Join as a sub'}</Button>}
            {isHost && <Button tone={inside ? 'primary' : 'plain'} className="btn-big" disabled={missing > 0} onClick={() => act({ type: 'start' })}>{settings.mode === 'captains' ? 'Start the draft' : 'Make the teams'}</Button>}
            {isHost && missing > 0 && <Button className="btn-big" onClick={call}>Ask for {missing} more</Button>}
            {isHost && voiceWaiting > 0 && <Button className="btn-big" onClick={fill}>Add {voiceWaiting} from voice</Button>}
            {inside && settings.mode === 'captains' && settings.captainMethod === 'volunteer' && (
              <Button className="btn-big" aria-pressed={volunteering} onClick={() => act({ type: 'volunteer', on: !volunteering })}>{volunteering ? "Don't captain" : "I'll captain"}</Button>
            )}
            {inside && <Button className="btn-big" onClick={() => act({ type: 'leave' })}>Leave</Button>}
          </div>
        </div>
      </header>

      <ol className="slots">
        {Array.from({ length: LOBBY_SIZE }, (_, i) => (
          <li key={playing[i] ?? `empty-${i}`}>
            {playing[i] ? (
              <Slot id={playing[i]} lobby={lobby} host={playing[i] === lobby.hostId} volunteer={lobby.volunteers.includes(playing[i])} onKick={isHost && playing[i] !== me.id ? () => act({ type: 'kick', playerId: playing[i]! }) : null} />
            ) : (
              <span className="slot slot-empty">{i + 1}</span>
            )}
          </li>
        ))}
      </ol>
      {subs.length > 0 && <p className="subs">Subs: {subs.map((id) => players.get(id)?.name).join(', ')}</p>}

      <section className="setup" aria-label="Lobby settings">
        <Setting title="Teams" note={settings.mode === 'captains' ? 'Two captains take turns picking.' : 'Everyone votes between three fair splits. Prefer and avoid picks count when teams stay even.'}>
          <Choice host={isHost} label="Teams" options={MODES} value={settings.mode} onChange={(mode) => set({ mode })} />
        </Setting>
        {settings.mode === 'captains' && (
          <Setting title="Captains" note="The lower-rated captain picks first.">
            <Choice host={isHost} label="Captains" options={CAPTAINS} value={settings.captainMethod} onChange={(captainMethod) => set({ captainMethod })} />
          </Setting>
        )}
        <Setting title="Length" note={settings.bestOf === 1 ? 'New teams after every game.' : `First to ${winsNeeded(settings.bestOf)} maps, with the same teams throughout. Every map counts for Elo.`}>
          <Choice host={isHost} label="Length" options={[...FORMATS]} value={String(settings.bestOf) as `${BestOf}`} onChange={(value) => set({ bestOf: Number(value) as BestOf })} />
        </Setting>
        <Setting title="Maps" note={mapNote(settings)}>
          <Choice host={isHost} label="Maps" options={MAPS} value={settings.mapMethod} onChange={(mapMethod) => set({ mapMethod })} />
        </Setting>
        <Setting title="Time per turn" note="Run out and it picks for you.">
          <Choice host={isHost} label="Time per turn" options={TIMERS} value={String(settings.turnSeconds)} onChange={(s) => set({ turnSeconds: Number(s) })} />
        </Setting>
      </section>
    </div>
  );
}

function mapNote({ mapMethod, bestOf }: LobbySettings): string {
  if (mapMethod === 'veto') return bestOf === 1 ? 'Take turns banning until one is left.' : 'Take turns banning and picking. The last one left is the decider.';
  return bestOf === 1 ? 'Never the same map twice in a row.' : 'A different map every time.';
}

function Setting({ title, note, children }: { title: string; note: string; children: React.ReactNode }) {
  return (
    <div className="setting">
      <h2>{title}</h2>
      {children}
      <p>{note}</p>
    </div>
  );
}

function Choice<T extends string>({ host, options, value, ...rest }: { host: boolean; label: string; options: { value: T; label: string }[]; value: T; onChange: (value: T) => void }) {
  if (host) return <Segmented options={options} value={value} {...rest} />;
  return <p className="setting-value">{options.find((option) => option.value === value)?.label ?? value}</p>;
}

function Slot({ id, lobby, host, volunteer, onKick }: { id: string; lobby: RoomProps['lobby']; host: boolean; volunteer: boolean; onKick: (() => void) | null }) {
  const player = usePlayer(id);
  if (!player) return <span className="slot" />;
  return (
    <Peek player={player} lobby={lobby} className="slot slot-taken">
      <AgentArt agent={player.agent} />
      {!player.agent && <Avatar player={player} size={72} />}
      <div className="slot-tags">
        {host && <span className="tag">Host</span>}
        {volunteer && <span className="tag">Captain?</span>}
        {!player.inVoice && <span className="tag tag-quiet">Not in voice</span>}
      </div>
      {onKick && <button type="button" className="slot-kick" aria-label={`Remove ${player.name}`} onClick={onKick}>×</button>}
      <div className="slot-name">
        <div>
          <BigName as="strong" name={player.name} min={18} />
          <p className="position">{positionOf(player)}</p>
        </div>
        <span>
          <RankIcon player={player} size={20} />
          {player.elo}
        </span>
      </div>
    </Peek>
  );
}
