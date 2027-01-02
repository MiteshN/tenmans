import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Lobby } from '../shared/types.ts';
import { App } from '../server/app.ts';
import type { Community } from '../server/community.ts';
import { Store } from '../server/db.ts';
import { Auth } from '../server/http/auth.ts';
import { Media } from '../server/http/media.ts';
import { createServer } from '../server/http/server.ts';
import { GameContent } from '../server/stats/content.ts';
import { noStats } from '../server/stats/provider.ts';

let server: FastifyInstance;
let left: Set<string>;

beforeEach(async () => {
  left = new Set();
  const store = new Store(':memory:');
  const content = new GameContent(store, noStats);
  const app = new App(store, noStats, content);
  for (const id of ['admin', 'player']) store.savePlayer(id, id, null);
  const community: Community = {
    name: 'Test',
    member: async (id) => (left.has(id) ? null : { id, name: id, avatar: null, admin: id === 'admin' }),
    splitVoice: async () => 0,
    mergeVoice: async () => 0,
    callPlayers: async () => {},
  };
  const auth = new Auth(app, community, { mode: 'demo', defaultUser: 'player' });
  server = await createServer({ app, community, auth, media: new Media('unused', content), backups: null, demo: false, logger: false });
});
afterEach(() => server.close());

const headers = { host: 'tenmans.test', origin: 'https://tenmans.test' };
async function login(id: string) {
  const response = await server.inject({ url: `/auth/login?as=${id}`, headers });
  const cookie = response.cookies.find((c) => c.name === 'tenmans_session')!;
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax' });
  return { ...headers, cookie: `${cookie.name}=${cookie.value}` };
}

it('shows nothing to people who are not signed in', async () => {
  for (const url of ['/api/bootstrap', '/api/players', '/api/ladder', '/api/matches', '/api/matches/1/bets', '/api/predictions', '/api/nights/1', '/api/versus/admin/player', '/api/acts/x/awards', '/api/admin/backups']) {
    expect((await server.inject({ url, headers })).statusCode).toBe(401);
  }
  const forged = { ...headers, cookie: 'tenmans_session=guess' };
  expect((await server.inject({ url: '/api/players', headers: forged })).statusCode).toBe(401);
});

it('refuses changes that come from another site', async () => {
  const me = await login('player');
  const create = (origin?: string) => {
    const { origin: _, ...rest } = me;
    return server.inject({ method: 'POST', url: '/api/lobbies', payload: {}, headers: origin ? { ...rest, origin } : rest });
  };
  expect((await create('https://evil.test')).statusCode).toBe(403);
  expect((await create(undefined)).statusCode).toBe(403);
  expect((await create(headers.origin)).statusCode).toBe(200);
});

it('keeps admin actions for admins', async () => {
  const [admin, player] = [await login('admin'), await login('player')];
  const seed = (who: typeof admin) => server.inject({ method: 'POST', url: '/api/admin/players/player/seed', payload: { seed: 1200 }, headers: who });
  expect((await seed(player)).statusCode).toBe(403);
  expect((await server.inject({ method: 'PUT', url: '/api/admin/pool', payload: { maps: null }, headers: player })).statusCode).toBe(403);
  const fix = (who: typeof admin) => server.inject({ method: 'POST', url: '/api/admin/matches/1/player', payload: { out: 'player', in: 'admin' }, headers: who });
  expect((await fix(player)).statusCode).toBe(403);
  expect((await server.inject({ url: '/api/admin/backups', headers: player })).statusCode).toBe(403);
  expect((await seed(admin)).statusCode).toBe(200);
  expect((await server.inject({ url: '/api/players', headers: player })).json()[0]).toMatchObject({ id: 'player', elo: 1200 });
});

it('explains broken rules, and survives nonsense', async () => {
  const me = await login('player');
  const lobby = (await server.inject({ method: 'POST', url: '/api/lobbies', payload: {}, headers: me })).json<Lobby>();
  const act = (payload: object) => server.inject({ method: 'POST', url: `/api/lobbies/${lobby.id}/action`, payload, headers: me });
  const early = await act({ type: 'start' });
  expect(early.statusCode).toBe(400);
  expect(early.json().error).toContain('You need 10 players');
  for (const payload of [{}, { type: 'nope' }, { type: 'report' }, { type: 'vote', option: 'x' }, { type: 'pick' }, { type: '__proto__' }]) {
    expect((await act(payload)).statusCode).toBe(400);
  }
  expect((await server.inject({ url: '/media/maps/..%2f..%2fsecret/splash.webp', headers: me })).statusCode).toBe(404);
});

it('signs out for good', async () => {
  const me = await login('player');
  await server.inject({ method: 'POST', url: '/auth/logout', headers: me });
  expect((await server.inject({ url: '/api/players', headers: me })).statusCode).toBe(401);
});

it('locks out someone who left the Discord server', async () => {
  const me = await login('player');
  left.add('player');
  expect((await server.inject({ url: '/api/players', headers: me })).statusCode).toBe(401);
});

it('answers for nights, comparisons and predictions, also when there is nothing yet', async () => {
  const me = await login('player');
  const get = async (url: string) => {
    const response = await server.inject({ url: `/api${url}`, headers: me });
    return [response.statusCode, response.json()];
  };
  expect(await get('/predictions')).toEqual([200, { board: [], mine: { points: 1000, free: 1000 } }]);
  expect(await get('/matches/1/bets')).toEqual([200, []]);
  expect(await get('/versus/player/admin')).toMatchObject([200, { together: { games: 0 }, matches: [] }]);
  for (const url of ['/nights/1', '/nights/x', '/versus/player/player', '/versus/player/nobody', '/acts/x/awards']) expect((await get(url))[0]).toBe(404);
});

it('lets anyone signed in refresh a profile, and says why when it cannot', async () => {
  const refresh = (who: Record<string, string>) => server.inject({ method: 'POST', url: '/api/players/admin/refresh', headers: who });
  expect((await refresh(headers)).statusCode).toBe(401);
  const response = await refresh(await login('player'));
  expect([response.statusCode, response.json().error]).toEqual([400, "Rank lookup isn't set up on this server yet."]);
});

it('only lets people turn tags on for themselves, and asks for players as the host', async () => {
  const [me, other] = [await login('player'), await login('admin')];
  const patch = (payload: object) => server.inject({ method: 'PATCH', url: '/api/me', payload, headers: me });
  const tagged = async () => (await server.inject({ url: '/api/players', headers: me })).json<{ id: string; pings: boolean }[]>().filter((card) => card.pings).map((card) => card.id);
  await patch({ pings: 'yes' });
  expect(await tagged()).toEqual([]);
  await patch({ pings: true });
  expect(await tagged()).toEqual(['player']);
  const lobby = (await server.inject({ method: 'POST', url: '/api/lobbies', payload: {}, headers: other })).json<Lobby>();
  const call = (who: typeof me) => server.inject({ method: 'POST', url: `/api/lobbies/${lobby.id}/call`, headers: who });
  expect((await call(me)).statusCode).toBe(400);
  expect((await call(other)).json()).toEqual({ tagged: 1 });
  expect((await server.inject({ method: 'POST', url: '/api/matches/1/bet', payload: { team: 0, stake: 50 }, headers: me })).statusCode).toBe(400);
});
