import { useEffect, useState } from 'react';
import { useTitle } from '../lib.ts';

const PROBLEMS: Record<string, string> = {
  'not-member': "That Discord account isn't in our server. Join it first, or sign in with a different account.",
  failed: "Discord didn't finish signing you in. Try again.",
};

export function Login() {
  useTitle('');
  const problem = PROBLEMS[new URLSearchParams(location.search).get('login') ?? ''];
  const next = location.pathname === '/' ? '' : `?next=${encodeURIComponent(location.pathname)}`;
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    fetch('/healthz').then((r) => r.json()).then((health) => setDemo(health.demo === true), () => {});
  }, []);
  return (
    <main className="login">
      <div className="login-half t0">
        <span aria-hidden="true">5</span>
      </div>
      <div className="login-half t1">
        <span aria-hidden="true">5</span>
      </div>
      <div className="login-card">
        <h1>Tenmans</h1>
        <p>Open a lobby, draft teams, ban maps and settle who's actually good.</p>
        {problem && <p className="problem" role="alert">{problem}</p>}
        <a className="btn btn-primary btn-big" href={`/auth/login${next}`}>Sign in with Discord</a>
        {demo && <a className="login-demo" href="/auth/login?as=newbie">Demo: sign in as someone new</a>}
      </div>
    </main>
  );
}
