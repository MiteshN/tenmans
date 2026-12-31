import type { Lobby, TeamIndex } from '../../../shared/types.ts';
import { mapStep, mapSteps, mapStepsMade, mapTurn, remainingMaps, turnOf } from '../../../server/core/lobby.ts';
import { Clock, MapArt } from '../ui.tsx';
import { otherTeam, useTeams, type RoomProps } from './Room.tsx';

export function VetoRoom({ lobby, act, myTurn }: RoomProps) {
  const teams = useTeams(lobby);
  const turn = turnOf(lobby)!;
  const picking = mapStep(lobby) === 'pick';
  const { bestOf } = lobby.settings;
  const hint = picking
    ? `This one gets played. ${teams.name(otherTeam(turn))} chooses the side.`
    : bestOf > 1 ? `Best of ${bestOf}. ${remainingMaps(lobby).length} maps left.` : `${remainingMaps(lobby).length} left. ${teams.name(mapTurn(0))} picks the side at the end.`;
  return (
    <div className="veto">
      <header className={`turn turn-${turn}`} aria-live="polite">
        <h1>{myTurn !== null ? (picking ? 'Pick a map' : 'Ban a map') : `${teams.name(turn)} ${picking ? 'picks' : 'bans'}`}</h1>
        <p>{hint}</p>
        <Clock deadline={lobby.deadline} total={lobby.settings.turnSeconds * 1000} />
      </header>
      {bestOf > 1 && <Steps lobby={lobby} name={teams.name} />}
      <ul className="strips">
        {lobby.mapPool.map((map) => {
          const ban = lobby.bans.find((b) => b.map === map);
          const order = lobby.maps.findIndex((m) => m.map === map);
          const by = ban?.team ?? lobby.maps[order]?.pickedBy ?? null;
          const label = ban ? `${map}, banned by ${teams.name(ban.team)}` : by !== null ? `${map}, picked by ${teams.name(by)} as map ${order + 1}` : `${picking ? 'Pick' : 'Ban'} ${map}`;
          return (
            <li key={map} className={`strip ${ban ? 'strip-out' : by !== null ? 'strip-picked' : ''}`}>
              <button type="button" disabled={by !== null || myTurn === null} onClick={() => act({ type: picking ? 'pickMap' : 'ban', map })} aria-label={label}>
                <MapArt map={map} />
                <span className="strip-name">{map}</span>
                {by !== null ? <span className={`strip-ban t${by}`}>{ban ? teams.name(by) : `Map ${order + 1}`}</span> : <span className="strip-hint">{picking ? 'Pick' : 'Ban'}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Every ban and pick of a series in order, so it's clear what's coming. */
function Steps({ lobby, name }: { lobby: Lobby; name: (team: TeamIndex) => string }) {
  const steps = mapSteps(lobby.mapPool.length, lobby.settings.bestOf);
  const made = mapStepsMade(lobby);
  return (
    <ol className="steps" aria-label="Bans and picks">
      {steps.map((kind, i) => {
        const team = mapTurn(i);
        const before = steps.slice(0, i).filter((step) => step === kind).length;
        const map = (kind === 'ban' ? lobby.bans : lobby.maps)[before]?.map;
        return (
          <li key={i} className={`step step-${team} ${i === made ? `step-now t${team}` : ''}`} aria-current={i === made ? 'step' : undefined}>
            <span>{kind === 'ban' ? 'Ban' : 'Pick'}</span>
            <strong>{map ?? name(team)}</strong>
          </li>
        );
      })}
      <li className="step"><span>Decider</span><strong>Last one left</strong></li>
    </ol>
  );
}

export function SideRoom({ lobby, act, myTurn }: RoomProps) {
  const teams = useTeams(lobby);
  const picker = lobby.maps.find((map) => map.startSide === null)?.pickedBy ?? null;
  const why = picker !== null ? `${teams.name(picker)} picked this map. ` : lobby.settings.bestOf > 1 ? 'This is the decider. ' : '';
  return (
    <div className="side-pick">
      <header>
        <h1>{lobby.map}</h1>
        <p aria-live="polite">{why}{myTurn !== null ? 'Which side do you start on?' : `${teams.name(turnOf(lobby)!)} is choosing a side.`}</p>
      </header>
      {myTurn !== null && (
        <div className="side-buttons">
          <button type="button" onClick={() => act({ type: 'side', side: 'attack' })}>Attack</button>
          <button type="button" onClick={() => act({ type: 'side', side: 'defense' })}>Defense</button>
        </div>
      )}
      <Clock deadline={lobby.deadline} total={lobby.settings.turnSeconds * 1000} />
    </div>
  );
}
