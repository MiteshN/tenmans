import { useNavigate, useParams } from 'react-router';
import type { Lobby, LobbyAction, TeamIndex } from '../../../shared/types.ts';
import { average } from '../../../server/core/elo.ts';
import { turnOf } from '../../../server/core/lobby.ts';
import { api, attempt, useTitle } from '../lib.ts';
import { useBoot, useStore } from '../store.ts';
import { Button, ConfirmButton, MapArt, Notice } from '../ui.tsx';
import { DraftRoom } from './Draft.tsx';
import { LiveRoom } from './Live.tsx';
import { OpenRoom } from './Open.tsx';
import { SideRoom, VetoRoom } from './Veto.tsx';
import { VoteRoom } from './Vote.tsx';

export type RoomProps = {
  lobby: Lobby;
  act: (action: LobbyAction) => Promise<unknown>;
  isHost: boolean;
  /** The team this viewer has to act for right now, if they're the captain on the clock. */
  myTurn: TeamIndex | null;
};

export const otherTeam = (team: TeamIndex): TeamIndex => (team === 0 ? 1 : 0);

export function useTeams(lobby: Lobby) {
  const players = useStore((s) => s.players);
  const elo = (id: string) => players.get(id)?.elo ?? 1000;
  return {
    elo,
    name: (team: TeamIndex) => players.get(lobby.captains?.[team] ?? '')?.name ?? `Team ${team + 1}`,
    avg: (team: TeamIndex) => Math.round(average(lobby.teams[team].map(elo))),
  };
}

const TITLES: Record<Lobby['status'], string> = {
  open: 'Lobby', voting: 'Vote for teams', drafting: 'Draft', veto: 'Maps', side: 'Pick a side', live: 'Live', finished: 'Finished', cancelled: 'Cancelled',
};

export function Room({ id }: { id?: string }) {
  const params = useParams();
  const lobbyId = id ?? params.id;
  const navigate = useNavigate();
  const { me } = useBoot();
  const lobby = useStore((s) => s.lobbies.find((l) => l.id === lobbyId));

  const turn = lobby ? turnOf(lobby) : null;
  const myTurn = turn !== null && lobby?.captains?.[turn] === me.id ? turn : null;
  useTitle(!lobby ? 'Lobby' : myTurn !== null ? 'Your turn' : lobby.status === 'open' ? `${Math.min(10, lobby.members.length)}/10` : TITLES[lobby.status]);

  if (!lobby) {
    return <Notice title="This lobby is closed" action={<Button tone="primary" onClick={() => navigate('/')}>Back to tonight</Button>}>It finished or got cancelled.</Notice>;
  }
  const act = (action: LobbyAction) => attempt(api(`/lobbies/${lobby.id}/action`, { body: action }));
  const isHost = lobby.hostId === me.id || me.admin;
  const props: RoomProps = { lobby, act, isHost, myTurn };

  return (
    <div className={`room room-${lobby.status}`}>
      {lobby.status === 'open' && <OpenRoom {...props} />}
      {lobby.status === 'voting' && <VoteRoom {...props} />}
      {lobby.status === 'drafting' && <DraftRoom {...props} />}
      {lobby.status === 'veto' && <VetoRoom {...props} />}
      {lobby.status === 'side' && <SideRoom {...props} />}
      {lobby.status === 'live' && <LiveRoom {...props} />}
      {(lobby.status === 'side' || lobby.status === 'live') && <MapArt map={lobby.map} className="room-map" />}
      {isHost && (
        <footer className="host-bar">
          {lobby.status !== 'open' && <ConfirmButton confirm="Sure? Start over" onConfirm={() => act({ type: 'reset' })}>Back to the lobby</ConfirmButton>}
          <ConfirmButton confirm="Sure? Cancel it" onConfirm={() => act({ type: 'cancel' })}>Cancel lobby</ConfirmButton>
        </footer>
      )}
    </div>
  );
}
