import { useState, type FormEvent } from 'react';
import type { TeamIndex } from '../../../shared/types.ts';
import { winChance } from '../../../server/core/elo.ts';
import { currentMap, isValidScore, seriesScore, teamOf, winsNeeded } from '../../../server/core/lobby.ts';
import { api, attempt } from '../lib.ts';
import { seriesLine, SeriesTiles } from '../Series.tsx';
import { useBoot, useStore } from '../store.ts';
import { Button } from '../ui.tsx';
import { TeamSlab } from './Draft.tsx';
import { PredictionPanel } from './Predict.tsx';
import { otherTeam, useTeams, type RoomProps } from './Room.tsx';
import { OddsBar } from './Vote.tsx';

export function LiveRoom({ lobby, act }: RoomProps) {
  const { me, statsEnabled } = useBoot();
  const teams = useTeams(lobby);
  const attackers: TeamIndex = lobby.startSide === 'attack' ? 0 : 1;
  const mine = teamOf(lobby, me.id);
  const canReport = mine !== null || me.admin;
  const [checking, setChecking] = useState(false);
  const names: [string, string] = [teams.name(0), teams.name(1)];
  const playing = currentMap(lobby);
  const { bestOf } = lobby.settings;
  const wins = seriesScore(lobby.maps);
  /** Maps from here on only get played if the series isn't decided first. */
  const certain = playing + winsNeeded(bestOf) - Math.max(...wins);

  const check = async () => {
    setChecking(true);
    const result = await attempt(api<{ found: boolean }>(`/matches/${lobby.matchId}/check`, { method: 'POST' }));
    setChecking(false);
    if (result?.found === false) useStore.getState().say("It isn't in anyone's match history yet. Give it a minute, or enter the score.");
  };
  const voice = async (split: boolean) => {
    const result = await attempt(api<{ moved: number }>(`/lobbies/${lobby.id}/voice`, { body: { split } }));
    if (result) useStore.getState().say(result.moved === 0 ? 'Nobody needed moving.' : `Moved ${result.moved} ${result.moved === 1 ? 'person' : 'people'}.`);
  };

  return (
    <div className="live">
      <TeamSlab lobby={lobby} team={0} active={false} />
      <section className="live-mid">
        {bestOf > 1 && (
          <div className="live-series">
            <p><strong>Map {playing + 1} of {bestOf}</strong> {playing > 0 && seriesLine(names, wins, bestOf)}</p>
            <SeriesTiles names={names} tiles={lobby.maps.map((m, i) => ({ key: m.map, map: m.map, score: m.score, current: i === playing, note: i === playing ? 'Now' : i < certain ? 'Next' : 'If needed' }))} />
          </div>
        )}
        <h1>{lobby.map}</h1>
        <p className="live-sides">
          <span className={`key t${attackers}`} />{teams.name(attackers)} attacks first
          <span className={`key t${otherTeam(attackers)}`} />{teams.name(otherTeam(attackers))} defends
        </p>
        <OddsBar chance={winChance(teams.avg(0), teams.avg(1))} names={names} />
        {mine === null && <PredictionPanel lobby={lobby} names={names} />}

        {lobby.report ? (
          <Pending lobby={lobby} act={act} canConfirm={me.admin || (mine !== null && mine !== teamOf(lobby, lobby.report.by))} canReject={canReport} />
        ) : (
          <>
            {statsEnabled && (
              <div className="live-find">
                <p>The result shows up here by itself once the game is over.</p>
                <Button disabled={checking} onClick={check}>{checking ? 'Checking…' : 'Check now'}</Button>
              </div>
            )}
            {canReport && <ScoreForm key={lobby.matchId} names={names} onSubmit={(score) => act({ type: 'report', score, matchId: lobby.matchId! })} submit="Report score" />}
          </>
        )}
        {canReport && (
          <div className="live-voice">
            <Button onClick={() => voice(true)}>Split voice</Button>
            <Button onClick={() => voice(false)}>Everyone back</Button>
          </div>
        )}
        {mine !== null && <PredictionPanel lobby={lobby} names={names} />}
      </section>
      <TeamSlab lobby={lobby} team={1} active={false} />
    </div>
  );
}

function Pending({ lobby, act, canConfirm, canReject }: Pick<RoomProps, 'lobby' | 'act'> & { canConfirm: boolean; canReject: boolean }) {
  const reporter = useStore((s) => s.players.get(lobby.report!.by));
  const [a, b] = lobby.report!.score;
  return (
    <div className="pending" role="status">
      <p>{reporter?.name} says it ended</p>
      <p className="pending-score num">{a}<span>:</span>{b}</p>
      {canConfirm ? <Button tone="primary" className="btn-big" onClick={() => act({ type: 'confirm' })}>That's right</Button> : <p className="muted">Waiting for someone on the other team to confirm.</p>}
      {canReject && <button type="button" className="text-button" onClick={() => act({ type: 'reject' })}>{canConfirm ? "That's wrong" : 'Take it back'}</button>}
    </div>
  );
}

export function ScoreForm({ names, onSubmit, submit, initial }: { names: [string, string]; onSubmit: (score: [number, number]) => void; submit: string; initial?: [number, number] }) {
  const [score, setScore] = useState<[string, string]>([String(initial?.[0] ?? ''), String(initial?.[1] ?? '')]);
  const [problem, setProblem] = useState(false);
  const send = (event: FormEvent) => {
    event.preventDefault();
    const result: [number, number] = [Number(score[0] || NaN), Number(score[1] || NaN)];
    if (!isValidScore(result)) return setProblem(true);
    setProblem(false);
    onSubmit(result);
  };
  return (
    <form className="score-form" onSubmit={send}>
      <div className="score-inputs">
        {([0, 1] as const).map((team) => (
          <label key={team}>
            <span>{names[team]}</span>
            <input className="num" inputMode="numeric" pattern="[0-9]*" maxLength={2} value={score[team]} aria-invalid={problem} onChange={(e) => setScore(team === 0 ? [e.target.value, score[1]] : [score[0], e.target.value])} />
          </label>
        ))}
      </div>
      {problem && <p className="problem" role="alert">That isn't a finished score. It's first to 13, or overtime from 12-12.</p>}
      <Button type="submit">{submit}</Button>
    </form>
  );
}
