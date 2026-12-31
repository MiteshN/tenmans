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
  };
  const auth = new Auth(app, community, { mode: 'demo', defaultUser: 'player' });
  server = await createServer({ app, community, auth, media: new Media('unused', content), demo: false, logger: false });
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
  for (const url of ['/api/bootstrap', '/api/players', '/api/ladder', '/api/matches']) {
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
