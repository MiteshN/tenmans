import type { TeamIndex } from '../../../shared/types.ts';
import { LOBBY_SIZE, starters } from '../../../server/core/lobby.ts';
import { Peek, positionOf } from '../Peek.tsx';
import { useMe, useStore } from '../store.ts';
import { AgentIcon, Avatar, Button, Clock } from '../ui.tsx';
import type { RoomProps } from './Room.tsx';

export function OddsBar({ chance, names }: { chance: number; names?: [string, string] }) {
  const first = Math.round(chance * 100);
  return (
    <div className="odds" role="img" aria-label={`Win chance: ${names?.[0] ?? 'blue'} ${first}%, ${names?.[1] ?? 'yellow'} ${100 - first}%`}>
      <span className="t0" style={{ flexGrow: first }}>{first}%</span>
      <span className="t1" style={{ flexGrow: 100 - first }}>{100 - first}%</span>
    </div>
  );
}

export function VoteRoom({ lobby, act, isHost }: RoomProps) {
  const me = useMe();
  const players = useStore((s) => s.players);
  const canVote = starters(lobby).includes(me.id);
  const mine = lobby.votes[me.id];
  const cast = Object.keys(lobby.votes).length;

  return (
    <div className="vote">
      <header className="room-head">
        <h1>Vote for teams</h1>
        <p>{cast} of {LOBBY_SIZE} voted. Ties go to the first split.</p>
        <Clock deadline={lobby.deadline} total={45_000} />
      </header>
      <ol className="ballots">
        {lobby.options.map((option, i) => {
          const voters = Object.entries(lobby.votes).filter(([, vote]) => vote === i).map(([id]) => id);
          return (
            <li key={i} className={`ballot ${mine === i ? 'ballot-mine' : ''}`}>
              <OddsBar chance={option.winChance} />
              <div className="ballot-teams">
                {([0, 1] as TeamIndex[]).map((team) => (
                  <ul key={team} className={`ballot-team side-${team}`}>
                    {option.teams[team].map((id) => {
                      const player = players.get(id);
                      return player && (
                        <li key={id} className={id === me.id ? 'is-me' : ''}>
                          <Peek player={player} lobby={lobby} className="ballot-player">
                            <AgentIcon agent={player.agent} />
                            <span className="ballot-who">
                              <span>{player.name}</span>
                              <span className="position">{positionOf(player)}</span>
                            </span>
                            <span className="num">{player.elo}</span>
                          </Peek>
                        </li>
                      );
                    })}
                    <li className="ballot-avg"><span>Average</span><span className="num">{option.avg[team]}</span></li>
                  </ul>
                ))}
              </div>
              {option.wishes?.total > 0 && (
                <p className="ballot-wishes">Follows {option.wishes.met} of {option.wishes.total} prefer and avoid picks</p>
              )}
              <div className="ballot-foot">
                <span className="voters" aria-label={`${voters.length} votes`}>
                  {voters.map((id) => players.get(id)).map((p) => p && <Avatar key={p.id} player={p} size={26} />)}
                  {voters.length === 0 && <span className="muted">No votes yet</span>}
                </span>
                {canVote && <Button tone={mine === i ? 'plain' : 'primary'} disabled={mine === i} onClick={() => act({ type: 'vote', option: i })}>{mine === i ? 'Your vote' : 'Vote'}</Button>}
              </div>
            </li>
          );
        })}
      </ol>
      {isHost && <div className="actions actions-center"><Button onClick={() => act({ type: 'lock' })}>Lock in the leader now</Button></div>}
    </div>
  );
}
