import { useMemo } from 'react';
import type { PlayerCard, TeamIndex } from '../../../shared/types.ts';
import { TEAM_SIZE, turnOf, undrafted } from '../../../server/core/lobby.ts';
import { fixed } from '../lib.ts';
import { useStore } from '../store.ts';
import { Peek, positionOf } from '../Peek.tsx';
import { AgentArt, AgentIcon, Avatar, BigName, Button, Clock, Form, RankIcon } from '../ui.tsx';
import { useTeams, type RoomProps } from './Room.tsx';

/** One side of the screen: the captain up top, then everyone they've picked. */
export function TeamSlab({ lobby, team, active }: { lobby: RoomProps['lobby']; team: TeamIndex; active: boolean }) {
  const players = useStore((s) => s.players);
  const teams = useTeams(lobby);
  const captain = players.get(lobby.captains?.[team] ?? '');
  const roster = lobby.teams[team];
  return (
    <section className={`slab t${team} ${active ? 'slab-active' : ''}`} aria-label={`Team ${teams.name(team)}`}>
      <AgentArt agent={captain?.agent} className={team === 0 ? 'art-left' : 'art-right'} />
      <header>
        <BigName as="h2" name={teams.name(team)} />
        <p className="num">{teams.avg(team)} <small>avg Elo</small></p>
      </header>
      <ol>
        {Array.from({ length: TEAM_SIZE }, (_, i) => {
          const player = players.get(roster[i] ?? '');
          return (
            <li key={roster[i] ?? `open-${i}`} className={player ? 'filled' : ''}>
              {player && (
                <Peek player={player} lobby={lobby} className="slab-player">
                  <span className="slab-who">
                    <span className="slab-name">{player.name}</span>
                    <span className="position">{positionOf(player)}</span>
                  </span>
                  <RankIcon player={player} size={22} />
                  <span className="num">{player.elo}</span>
                </Peek>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function DraftRoom({ lobby, act, myTurn }: RoomProps) {
  const players = useStore((s) => s.players);
  const teams = useTeams(lobby);
  const turn = turnOf(lobby)!;
  const pool = useMemo(
    () => undrafted(lobby).map((id) => players.get(id)).filter((p): p is PlayerCard => p !== undefined).sort((a, b) => b.elo - a.elo),
    [lobby, players],
  );
  const last = lobby.picks.at(-1);

  return (
    <div className="draft">
      <TeamSlab lobby={lobby} team={0} active={turn === 0} />
      <section className="pool">
        <header className={`turn turn-${turn}`} aria-live="polite">
          <h1>{myTurn !== null ? 'Your pick' : `${teams.name(turn)} picks`}</h1>
          <Clock deadline={lobby.deadline} total={lobby.settings.turnSeconds * 1000} />
        </header>
        <ul className="pool-list">
          {pool.map((player) => (
            <li key={player.id}>
              <PoolCard player={player} lobby={lobby} onPick={myTurn !== null ? () => act({ type: 'pick', playerId: player.id }) : null} />
            </li>
          ))}
        </ul>
        {last && (
          <p key={lobby.picks.length} className={`last-pick t${last.team}`}>
            <strong>{players.get(last.playerId)?.name}</strong> to {teams.name(last.team)}
            {last.auto && ' (time ran out)'}
          </p>
        )}
      </section>
      <TeamSlab lobby={lobby} team={1} active={turn === 1} />
    </div>
  );
}

function PoolCard({ player, lobby, onPick }: { player: PlayerCard; lobby: RoomProps['lobby']; onPick: (() => void) | null }) {
  const agents = player.played?.agents ?? player.customAgents;
  return (
    <Peek player={player} lobby={lobby} className="pool-card">
      <div className="pool-art">
        <AgentArt agent={player.agent} />
        {!player.agent && <Avatar player={player} size={52} />}
      </div>
      <div className="pool-body">
        <h3>
          {player.name}
          <RankIcon player={player} size={24} />
        </h3>
        <div className="pool-plays">
          <p className="position">{positionOf(player)}</p>
          <span>{agents.map((a) => <AgentIcon key={a.agent} agent={a.agent} />)}</span>
        </div>
        <dl>
          <div><dt>Elo</dt><dd>{player.elo}</dd></div>
          <div><dt>ACS</dt><dd>{fixed(player.acs)}</dd></div>
          <div><dt>K/D</dt><dd>{fixed(player.kd, 2)}</dd></div>
          <div><dt>Last 5</dt><dd><Form results={player.form} /></dd></div>
        </dl>
      </div>
      {onPick && <Button tone="primary" className="pool-pick" onClick={onPick}>Pick {player.name}</Button>}
    </Peek>
  );
}
