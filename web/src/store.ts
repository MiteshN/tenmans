import { create } from 'zustand';
import type { Bootstrap, Lobby, PlayerCard, Predictions, ServerEvent } from '../../shared/types.ts';
import { api, ApiError } from './lib.ts';

type State = {
  status: 'loading' | 'signed-out' | 'ready' | 'failed';
  boot: Bootstrap | null;
  players: Map<string, PlayerCard>;
  lobbies: Lobby[];
  /** Predictions for live games, by match id. */
  predictions: Record<number, Predictions>;
  /** Server time minus this device's time, so countdowns agree on every screen. */
  clockOffset: number;
  online: boolean;
  /** The latest match that finished or changed, with a counter so repeats still register. */
  match: { id: number; seq: number } | null;
  toast: { text: string; id: number } | null;
  load: () => Promise<void>;
  say: (text: string) => void;
  hush: () => void;
};

let socket: WebSocket | null = null;
let retry = 0;

export const useStore = create<State>((set, get) => ({
  status: 'loading',
  boot: null,
  players: new Map(),
  lobbies: [],
  predictions: {},
  clockOffset: 0,
  online: true,
  match: null,
  toast: null,

  async load() {
    try {
      const [boot, players] = await Promise.all([api<Bootstrap>('/bootstrap'), api<PlayerCard[]>('/players')]);
      set({ boot, players: byId(players), status: 'ready' });
      connect();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) set({ status: 'signed-out' });
      else if (get().status === 'loading') set({ status: 'failed' });
    }
  },

  say(text) {
    const id = Date.now();
    set({ toast: { text, id } });
    setTimeout(() => get().toast?.id === id && set({ toast: null }), 6000);
  },
  hush: () => set({ toast: null }),
}));

const byId = (players: PlayerCard[]) => new Map(players.map((player) => [player.id, player]));

function connect() {
  if (socket) return;
  const url = new URL('/ws', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url);
  socket = ws;

  ws.onopen = () => {
    // After a dropped connection, catch up on everything missed.
    if (retry > 0) void useStore.getState().load();
    retry = 0;
    useStore.setState({ online: true });
  };
  ws.onmessage = (message) => {
    const event = JSON.parse(message.data) as ServerEvent;
    const state = useStore.getState();
    if (event.type === 'lobbies') useStore.setState({ lobbies: event.lobbies, predictions: event.predictions, clockOffset: event.now - Date.now() });
    else if (event.type === 'players') useStore.setState({ players: byId(event.players) });
    else if (event.type === 'match') useStore.setState({ match: { id: event.matchId, seq: (state.match?.seq ?? 0) + 1 } });
    else if (event.type === 'content') void state.load();
    else if (event.type === 'voice' && state.boot) {
      const voice = new Set(event.members);
      useStore.setState({
        boot: { ...state.boot, voiceMembers: event.members },
        players: byId([...state.players.values()].map((player) => ({ ...player, inVoice: voice.has(player.id) }))),
      });
    }
  };
  ws.onclose = (event) => {
    socket = null;
    if (event.code === 4401) return useStore.setState({ status: 'signed-out' });
    retry++;
    if (retry > 1) useStore.setState({ online: false });
    setTimeout(connect, Math.min(10_000, 500 * 2 ** retry));
  };
}

/** Everyone signed in has a boot; only call this inside signed-in pages. */
export const useBoot = () => useStore((s) => s.boot!);
export const useMe = () => useStore((s) => s.boot!.me);
export const usePlayer = (id: string | null | undefined) => useStore((s) => (id ? s.players.get(id) : undefined));

export function useGameArt() {
  const boot = useStore((s) => s.boot);
  return {
    agent: (id: string | null | undefined) => boot?.agents.find((agent) => agent.id === id) ?? null,
    mapUrl: (name: string | null | undefined, kind: 'splash' | 'list' = 'splash') => {
      const map = boot?.maps.find((m) => m.name === name);
      return map ? `/media/maps/${map.id}/${kind}.webp` : null;
    },
  };
}
