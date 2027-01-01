import '@fontsource-variable/archivo/wdth.css';
import './app.css';
import { Component, useEffect, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { seriesScore, turnOf } from '../../server/core/lobby.ts';
import { Ladder } from './pages/Ladder.tsx';
import { Login } from './pages/Login.tsx';
import { MatchPage, Matches } from './pages/Matches.tsx';
import { NightPage } from './pages/Night.tsx';
import { Onboarding } from './pages/Onboarding.tsx';
import { PlayerPage } from './pages/Player.tsx';
import { Roster } from './pages/Roster.tsx';
import { Settings } from './pages/Settings.tsx';
import { Tonight } from './pages/Tonight.tsx';
import { VersusPage } from './pages/Versus.tsx';
import { Room } from './room/Room.tsx';
import { useBoot, usePlayer, useStore } from './store.ts';
import { TurnAlert } from './sound.tsx';
import { useNow } from './lib.ts';
import { Avatar, Button, Notice, Toast } from './ui.tsx';

function Main() {
  const { status, boot, load } = useStore();
  useEffect(() => void load(), [load]);

  if (status === 'loading') return <div className="loading" aria-label="Loading" />;
  if (status === 'failed') {
    return <Notice title="Can't reach Tenmans" action={<Button tone="primary" onClick={() => location.reload()}>Try again</Button>}>The server isn't answering. It may be restarting.</Notice>;
  }
  if (status === 'signed-out' || !boot) return <Login />;
  if (boot.needsRiotId && !sessionStorage.getItem('skip-riot')) return <Onboarding />;
  return (
    <>
      <Header />
      <ScrollToTop />
      <ResultWatcher />
      <TurnAlert />
      <main>
        <Routes>
          <Route path="/" element={<Tonight />} />
          <Route path="/lobby/:id" element={<Room />} />
          <Route path="/ladder" element={<Ladder />} />
          <Route path="/matches" element={<Matches />} />
          <Route path="/matches/:id" element={<MatchPage />} />
          <Route path="/nights/:matchId" element={<NightPage />} />
          <Route path="/players" element={<Roster />} />
          <Route path="/players/:id" element={<PlayerPage />} />
          <Route path="/versus/:a?/:b?" element={<VersusPage />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </>
  );
}

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    // Braces matter: scrollTo returns a promise in newer browsers, which React would call as a cleanup.
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

/**
 * Opens the result for everyone who was in the room. This lives outside the room,
 * because the lobby closes a moment before its result arrives.
 */
function ResultWatcher() {
  const { me } = useBoot();
  const lobbies = useStore((s) => s.lobbies);
  const match = useStore((s) => s.match);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const watching = useRef(new Set<number>());
  for (const lobby of lobbies) {
    const here = pathname === `/lobby/${lobby.id}` || lobby.members.includes(me.id);
    if (lobby.matchId !== null && here) watching.current.add(lobby.matchId);
  }
  useEffect(() => {
    if (!match || !watching.current.delete(match.id)) return;
    // More maps to come: stay in the room.
    const running = lobbies.find((lobby) => lobby.maps.some((map) => map.matchId === match.id));
    const done = running?.maps.find((map) => map.matchId === match.id);
    if (running && done?.score) {
      const [a, b] = done.score;
      const winner = useStore.getState().players.get(running.captains?.[a > b ? 0 : 1] ?? '')?.name;
      return useStore.getState().say(`${winner} wins ${done.map} ${Math.max(a, b)}–${Math.min(a, b)}. Next up: ${running.map}.`);
    }
    // Don't pull anyone away from a page they went to look at.
    if (pathname === '/' || pathname.startsWith('/lobby/')) navigate(`/matches/${match.id}`);
  }, [match]);
  return null;
}

function Header() {
  const { me } = useBoot();
  const card = usePlayer(me.id);
  const online = useStore((s) => s.online);
  return (
    <header className="header">
      <Link className="wordmark" to="/">
        <img src="/icon.svg" alt="" width="28" height="28" />
        Tenmans
      </Link>
      <nav className="nav" aria-label="Main">
        <NavLink to="/" end>Tonight</NavLink>
        <NavLink to="/ladder">Ladder</NavLink>
        <NavLink to="/players">Roster</NavLink>
        <NavLink to="/matches">Matches</NavLink>
        {me.admin && <NavLink to="/settings">Settings</NavLink>}
      </nav>
      <ScoreBug />
      {!online && <span className="offline" role="status">Reconnecting…</span>}
      <Link className="me" to={`/players/${me.id}`} aria-label="Your profile">
        <Avatar player={card ?? me} size={34} />
      </Link>
    </header>
  );
}

/** What's happening in the lobby right now, wherever you are on the site. */
function ScoreBug() {
  const { pathname } = useLocation();
  const { me } = useBoot();
  const lobbies = useStore((s) => s.lobbies);
  const players = useStore((s) => s.players);
  const lobby = lobbies.find((l) => l.members.includes(me.id)) ?? lobbies[0];
  const now = useNow(lobby?.deadline != null, 500);
  if (!lobby || pathname.startsWith('/lobby/') || (pathname === '/' && lobbies.length === 1)) return null;

  if (!lobby.captains) {
    return (
      <Link className="bug" to={`/lobby/${lobby.id}`}>
        <span className="bug-mid">{lobby.status === 'voting' ? 'Vote for teams' : `Lobby ${Math.min(10, lobby.members.length)}/10`}</span>
      </Link>
    );
  }
  const turn = turnOf(lobby);
  const seconds = lobby.deadline ? Math.max(0, Math.ceil((lobby.deadline - now) / 1000)) : null;
  const mine = turn !== null && lobby.captains[turn] === me.id;
  const live = lobby.settings.bestOf > 1 ? seriesScore(lobby.maps).join('–') : 'Live';
  return (
    <Link className="bug" to={`/lobby/${lobby.id}`}>
      <span className={`bug-team t0 ${turn === 0 ? 'on' : ''}`}>{players.get(lobby.captains[0])?.name}</span>
      <span className="bug-mid">{mine ? `Your turn ${seconds}` : (seconds ?? live)}</span>
      <span className={`bug-team t1 ${turn === 1 ? 'on' : ''}`}>{players.get(lobby.captains[1])?.name}</span>
    </Link>
  );
}

/** Shows something useful instead of a blank page if a screen crashes. */
class ErrorScreen extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return <Notice title="That broke" action={<Button tone="primary" onClick={() => location.assign('/')}>Reload Tenmans</Button>}>This page hit a bug. Your lobby and results are safe on the server.</Notice>;
  }
}

createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <ErrorScreen>
      <Main />
    </ErrorScreen>
    <Toast />
  </BrowserRouter>,
);
