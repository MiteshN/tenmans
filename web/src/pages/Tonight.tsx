import { useState } from 'react';
import { Link } from 'react-router';
import type { LadderRow, Lobby, MatchSummary, Mode } from '../../../shared/types.ts';
import { api, attempt, useApi, useNow, useTitle } from '../lib.ts';
import { FORMATS, MODES } from '../room/Open.tsx';
import { Room } from '../room/Room.tsx';
import { useBoot, useStore } from '../store.ts';
import { Avatar, Button, Delta, MapArt, Segmented } from '../ui.tsx';
import { MatchList } from './Matches.tsx';

export function Tonight() {
  const { me } = useBoot();
  const lobbies = useStore((s) => s.lobbies);
  const mine = lobbies.find((lobby) => lobby.members.includes(me.id));
  // With one lobby going, the front page is that lobby.
  const only = mine ?? (lobbies.length === 1 ? lobbies[0] : undefined);
  return only ? <Room id={only.id} /> : <Idle lobbies={lobbies} />;
}

function Idle({ lobbies }: { lobbies: Lobby[] }) {
  useTitle('Tonight');
  const boot = useBoot();
  const players = useStore((s) => s.players);
  const pings = players.get(boot.me.id)?.pings;
  const change = useStore((s) => s.match?.seq);
  const [mode, setMode] = useState<Mode>('captains');
  const [bestOf, setBestOf] = useState<(typeof FORMATS)[number]['value']>('1');
  const act = boot.acts[0];
  const matches = useApi<MatchSummary[]>('/matches', change).data;
  const ladder = useApi<LadderRow[]>(act ? `/ladder?act=${act.id}` : '/ladder', change).data;
  const voice = boot.voiceMembers.map((id) => players.get(id)).filter((p) => p !== undefined);
  const recent = matches?.filter((match) => match.status === 'done');
  const top = ladder && [...ladder].sort((a, b) => (act ? b.gained - a.gained : b.elo - a.elo)).slice(0, 5);
  const art = recent?.[0]?.map ?? boot.mapPool[0] ?? null;

  return (
    <div className="tonight">
      <section className="hero">
        <MapArt map={art} className="hero-map" />
        <div className="hero-body">
          <h1>{lobbies.length > 0 ? 'Games are on' : 'Get ten in'}</h1>
          {voice.length > 0 && (
            <p className="hero-voice">
              <span className="voters">{voice.map((p) => <Avatar key={p.id} player={p} size={30} />)}</span>
              {voice.length === 1 ? `${voice[0]!.name} is in voice right now` : `${voice.length} of you are in voice right now`}
            </p>
          )}
          {lobbies.map((lobby) => (
            <Link key={lobby.id} className="btn btn-big" to={`/lobby/${lobby.id}`}>
              {players.get(lobby.hostId)?.name}'s lobby, {Math.min(10, lobby.members.length)}/10
            </Link>
          ))}
          <div className="hero-open">
            <Segmented label="How teams get made" options={MODES} value={mode} onChange={setMode} />
            <Segmented label="How many maps" options={[...FORMATS]} value={bestOf} onChange={setBestOf} />
            <Button tone="primary" className="btn-big" onClick={() => attempt(api('/lobbies', { body: { mode, bestOf: Number(bestOf) } }))}>Open a lobby</Button>
          </div>
          {pings === false && <button type="button" className="text-button" onClick={() => attempt(api('/me', { method: 'PATCH', body: { pings: true } }))}>Tag me in Discord when a lobby opens</button>}
        </div>
      </section>

      <div className="tonight-columns">
        <section>
          <header className="section-head">
            <h2>{act?.name ?? 'Ladder'}</h2>
            {act && <ActEnds end={act.end} />}
          </header>
          {top?.length === 0 && <p className="muted">Nobody has played this act yet. First win takes the lead.</p>}
          <ol className="top-five">
            {top?.map((row, i) => {
              const player = players.get(row.playerId);
              return player && (
                <li key={row.playerId}>
                  <Link to={`/players/${player.id}`}>
                    <span className="place num">{i + 1}</span>
                    <Avatar player={player} size={36} />
                    <strong>{player.name}</strong>
                    <span className="muted num">{row.wins}W {row.losses}L</span>
                    {act ? <Delta value={row.gained} /> : <span className="num">{row.elo}</span>}
                  </Link>
                </li>
              );
            })}
          </ol>
          <Link className="more" to="/ladder">Full ladder</Link>
        </section>
        <section>
          <header className="section-head"><h2>Latest games</h2></header>
          {recent?.length === 0 && <p className="muted">No games yet. The first one shows up here.</p>}
          <MatchList matches={recent ?? []} atLeast={4} />
          <Link className="more" to="/matches">All matches</Link>
        </section>
      </div>
    </div>
  );
}

function ActEnds({ end }: { end: number }) {
  const days = Math.ceil((end - useNow(false)) / 86_400_000);
  if (days <= 0) return null;
  return <p className="muted">{days === 1 ? 'Last day' : `Ends in ${days} days`}</p>;
}
