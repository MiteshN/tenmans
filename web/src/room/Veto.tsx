import type { Lobby, TeamIndex } from '../../../shared/types.ts';
import { mapStep, mapSteps, mapStepsMade, mapTurn, remainingMaps, turnOf } from '../../../server/core/lobby.ts';
import { mapRecord, type MapRecord } from '../../../server/core/maps.ts';
import { useStore } from '../store.ts';
import { Clock, MapArt } from '../ui.tsx';
import { otherTeam, useTeams, type RoomProps } from './Room.tsx';

export function VetoRoom({ lobby, act, myTurn }: RoomProps) {
  const teams = useTeams(lobby);
  const players = useStore((s) => s.players);
  // Nothing to show until somebody's games have been looked up.
  const known = lobby.teams.flat().some((id) => players.get(id)?.maps.length);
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
          const records = lobby.teams.map((team) => mapRecord(team, map, (id) => players.get(id)));
          const ban = lobby.bans.find((b) => b.map === map);
          const order = lobby.maps.findIndex((m) => m.map === map);
          const by = ban?.team ?? lobby.maps[order]?.pickedBy ?? null;
          const label = ban ? `${map}, banned by ${teams.name(ban.team)}` : by !== null ? `${map}, picked by ${teams.name(by)} as map ${order + 1}` : `${picking ? 'Pick' : 'Ban'} ${map}. ${records.map(({ rate, games }, i) => `${teams.name(i as TeamIndex)}: ${rate === null ? 'too few games' : `${rate}% of ${games} games won`}`).join(', ')}`;
          return (
            <li key={map} className={`strip ${ban ? 'strip-out' : by !== null ? 'strip-picked' : ''}`}>
              <button type="button" disabled={by !== null || myTurn === null} onClick={() => act({ type: picking ? 'pickMap' : 'ban', map })} aria-label={label}>
                <MapArt map={map} />
                <span className="strip-name">{map}</span>
                {by === null && known && <Records records={records} name={teams.name} />}
                {by !== null ? <span className={`strip-ban t${by}`}>{ban ? teams.name(by) : `Map ${order + 1}`}</span> : <span className="strip-hint">{picking ? 'Pick' : 'Ban'}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {known && <p className="veto-note">The numbers are how often each team's players win on that map: ranked games from the last six months and 10-mans, added up.</p>}
    </div>
  );
}

function Records({ records, name }: { records: MapRecord[]; name: (team: TeamIndex) => string }) {
  const [a, b] = records.map((record) => record.rate ?? 0) as [number, number];
  return (
    <span className="records">
      {records.map(({ games, rate }, team) => (
        <span key={team} className={`record record-${team} ${(team === 0 ? a > b : b > a) ? 'record-best' : ''}`}>
          <small>{name(team as TeamIndex)}</small>
          <strong className="num">{rate === null ? '–' : `${rate}%`}</strong>
          <small className="record-games">{games} {games === 1 ? 'game' : 'games'}</small>
        </span>
      ))}
    </span>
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
