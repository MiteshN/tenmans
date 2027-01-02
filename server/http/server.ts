// The website's API, live updates and static files.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Bootstrap, LobbyAction, LobbySettings, MatchDetail, Role, ServerEvent } from '../../shared/types.ts';
import type { App } from '../app.ts';
import type { Community, Member } from '../community.ts';
import { isValidScore, LobbyError } from '../core/lobby.ts';
import { StatsError } from '../stats/provider.ts';
import type { Backups } from '../backup.ts';
import type { Auth } from './auth.ts';
import type { Media } from './media.ts';

declare module 'fastify' {
  interface FastifyRequest {
    member: Member;
  }
}

const GAME = 'valorant' as const;
const ROLES: Role[] = ['Duelist', 'Initiator', 'Controller', 'Sentinel'];
const LINK_COOLDOWN_MS = 5_000;

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export async function createServer(deps: {
  app: App;
  community: Community;
  auth: Auth;
  media: Media;
  backups: Backups | null;
  demo: boolean;
  logger: boolean;
}): Promise<FastifyInstance> {
  const { app, community, auth, media } = deps;
  const server = Fastify({ logger: deps.logger ? { level: 'warn' } : false, trustProxy: true, bodyLimit: 16 * 1024 });
  await server.register(cookie);
  await server.register(websocket, { options: { maxPayload: 1024 } });

  server.addHook('onSend', async (_request, reply) => {
    reply.headers({
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' https://cdn.discordapp.com data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  // Requests that change something must come from this site.
  server.addHook('onRequest', async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD' && !sameOrigin(request)) throw new HttpError(403, 'Wrong origin.');
  });

  server.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const expected = error instanceof LobbyError || error instanceof StatsError;
    const status = expected ? 400 : (error.statusCode ?? 500);
    if (status >= 500) request.log.error(error);
    return reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the server. Try again.' : error.message });
  });

  server.get('/healthz', async () => ({ ok: true, demo: deps.demo }));
  auth.register(server);

  server.get<{ Params: { group: string; id: string; file: string } }>('/media/:group/:id/:file', async (request, reply) => {
    const { group, id, file } = request.params;
    const image = file.endsWith('.webp') ? await media.get(group, id, file.slice(0, -5)).catch(() => null) : null;
    if (!image) return reply.code(404).header('Cache-Control', 'public, max-age=60').send();
    return reply.type('image/webp').header('Cache-Control', 'public, max-age=2592000').send(image);
  });

  // ---- API (members only) -------------------------------------------------

  await server.register(async (api) => {
    api.addHook('preHandler', async (request) => {
      const member = await auth.user(request);
      if (!member) throw new HttpError(401, 'Sign in with Discord first.');
      request.member = member;
    });
    const actor = (request: FastifyRequest) => ({ id: request.member.id, admin: request.member.admin });
    const admin = (request: FastifyRequest) => {
      if (!request.member.admin) throw new HttpError(403, 'Only admins can do that.');
    };
    const lastLink = new Map<string, number>();

    api.get('/bootstrap', async (request): Promise<Bootstrap> => {
      const { id, name, avatar, admin } = request.member;
      const pool = app.content.pool();
      return {
        me: { id, name, avatar, admin },
        agents: app.content.agents,
        maps: app.content.maps,
        mapPool: pool.maps,
        mapPoolSource: pool.source,
        acts: app.content.acts(),
        needsRiotId: app.stats.enabled && !app.store.accounts(GAME).some((account) => account.playerId === id),
        demo: deps.demo,
        statsEnabled: app.stats.enabled,
        serverName: community.name,
        voiceMembers: app.voiceMembers(),
      };
    });

    api.get('/players', async () => app.players());

    api.get<{ Params: { id: string } }>('/players/:id', async (request) => {
      const profile = app.profile(request.params.id);
      if (!profile) throw new HttpError(404, "That player doesn't exist.");
      return profile;
    });

    api.post<{ Params: { id: string } }>('/players/:id/refresh', async (request) => {
      await app.refreshPlayer(request.params.id);
      return { ok: true };
    });

    /** `act` is an act id; leave it out for all time. */
    api.get<{ Querystring: { act?: string } }>('/ladder', async (request) => {
      if (!request.query.act) return app.store.ladder(GAME, 0, Number.MAX_SAFE_INTEGER);
      const act = app.content.acts().find((a) => a.id === request.query.act);
      if (!act) throw new HttpError(404, "That act doesn't exist.");
      return app.store.ladder(GAME, act.start, act.end);
    });

    api.get<{ Params: { id: string } }>('/acts/:id/awards', async (request) => {
      const act = app.content.acts().find((a) => a.id === request.params.id);
      if (!act) throw new HttpError(404, "That act doesn't exist.");
      return app.actAwards(act);
    });

    /** The night a match was played in. */
    api.get<{ Params: { matchId: string } }>('/nights/:matchId', async (request) => {
      const night = app.night(Number(request.params.matchId) || 0);
      if (!night) throw new HttpError(404, "That game isn't there any more.");
      return night;
    });

    api.get<{ Params: { a: string; b: string } }>('/versus/:a/:b', async (request) => {
      const versus = app.versus(request.params.a, request.params.b);
      if (!versus) throw new HttpError(404, 'Pick two different players.');
      return versus;
    });

    api.get('/predictions', async (request) => ({ board: app.predictors(), mine: app.points(request.member.id) }));

    api.post<{ Params: { id: string }; Body: { team: number; stake: number } | null }>('/matches/:id/bet', async (request) =>
      app.bet(Number(request.params.id) || 0, request.member.id, request.body?.team, request.body?.stake),
    );

    api.get<{ Querystring: { before?: string } }>('/matches', async (request) =>
      app.store.matches({ game: GAME, before: Number(request.query.before) || undefined, limit: 20, includeVoid: request.member.admin }),
    );

    api.get<{ Params: { id: string } }>('/matches/:id/bets', async (request) => app.bets(Number(request.params.id)));
    api.get<{ Params: { id: string } }>('/matches/:id', async (request): Promise<MatchDetail> => {
      const match = app.store.match(Number(request.params.id) || 0);
      if (!match) throw new HttpError(404, "That match doesn't exist.");
      return { ...match, duels: app.store.duels([match.id]) };
    });

    api.post<{ Params: { id: string } }>('/matches/:id/check', async (request) => {
      const id = Number(request.params.id) || 0;
      if (!app.stats.enabled) throw new HttpError(400, "Match lookup isn't set up. Enter the score by hand.");
      return { found: await app.checkNow(id) };
    });

    api.post<{ Params: { id: string } }>('/matches/:id/again', async (request) =>
      app.playAgain(Number(request.params.id) || 0, actor(request)),
    );

    api.post<{ Body: Partial<LobbySettings> | null }>('/lobbies', async (request) => app.create(request.member.id, request.body ?? {}));

    api.post<{ Params: { id: string }; Body: LobbyAction }>('/lobbies/:id/action', async (request) => {
      if (typeof request.body?.type !== 'string') throw new HttpError(400, 'Unknown action.');
      return app.act(request.params.id, actor(request), request.body);
    });

    api.post<{ Params: { id: string } }>('/lobbies/:id/fill', async (request) => ({
      joined: app.fillFromVoice(request.params.id, actor(request)),
    }));

    api.post<{ Params: { id: string } }>('/lobbies/:id/call', async (request) => {
      const { lobby, ids, missing } = app.callPlayers(request.params.id, actor(request));
      await community.callPlayers(lobby, ids, missing);
      return { tagged: ids.length };
    });

    api.post<{ Params: { id: string }; Body: { split: boolean } }>('/lobbies/:id/voice', async (request) => {
      const lobby = app.lobby(request.params.id);
      if (!request.member.admin && !lobby.members.includes(request.member.id)) throw new HttpError(403, "You're not in this lobby.");
      return { moved: request.body?.split ? await community.splitVoice(lobby) : await community.mergeVoice(lobby.id) };
    });

    api.post<{ Body: { riotId?: string } }>('/me/riot', async (request) => {
      const { id } = request.member;
      if (Date.now() - (lastLink.get(id) ?? 0) < LINK_COOLDOWN_MS) throw new HttpError(429, 'Give it a few seconds, then try again.');
      lastLink.set(id, Date.now());
      await app.linkRiot(id, String(request.body?.riotId ?? ''));
      return { ok: true };
    });

    api.delete('/me/riot', async (request) => {
      app.unlinkRiot(request.member.id);
      return { ok: true };
    });

    api.patch<{ Body: { roles?: Role[]; agent?: string | null; prefer?: string | null; avoid?: string | null; pings?: boolean } }>('/me', async (request) => {
      const { roles, agent, prefer, avoid, pings } = request.body ?? {};
      if (typeof pings === 'boolean') app.setPings(request.member.id, pings);
      app.setChoices(request.member.id, {
        ...(Array.isArray(roles) ? { roles: ROLES.filter((role) => roles.includes(role)) } : {}),
        ...(agent === undefined ? {} : { agent: app.content.agents.find((a) => a.id === agent)?.id ?? null }),
        ...(prefer === undefined ? {} : { prefer: prefer === null ? null : String(prefer) }),
        ...(avoid === undefined ? {} : { avoid: avoid === null ? null : String(avoid) }),
      });
      return { ok: true };
    });

    // ---- Admin ------------------------------------------------------------

    api.put<{ Body: { maps: string[] | null } }>('/admin/pool', async (request) => {
      admin(request);
      const wanted = request.body?.maps;
      const maps = Array.isArray(wanted) ? app.content.maps.map((map) => map.name).filter((name) => wanted.includes(name)) : null;
      if (maps && maps.length < 1) throw new HttpError(400, 'Pick at least one map.');
      app.content.setManualPool(maps);
      app.emit('content');
      return app.content.pool();
    });

    api.post<{ Params: { id: string }; Body: { void: boolean } }>('/admin/matches/:id/void', async (request) => {
      admin(request);
      app.setVoid(Number(request.params.id) || 0, request.body?.void === true);
      return { ok: true };
    });

    api.post<{ Params: { id: string }; Body: { score: [number, number] } }>('/admin/matches/:id/score', async (request) => {
      admin(request);
      const score = request.body?.score;
      if (!Array.isArray(score) || score.length !== 2 || !isValidScore(score)) throw new HttpError(400, "That isn't a finished Valorant score.");
      app.correctScore(Number(request.params.id) || 0, score);
      return { ok: true };
    });

    api.post<{ Params: { id: string }; Body: { out: string; in: string } }>('/admin/matches/:id/player', async (request) => {
      admin(request);
      app.fixPlayer(Number(request.params.id) || 0, String(request.body?.out), String(request.body?.in));
      return { ok: true };
    });

    api.get('/admin/backups', async (request) => {
      admin(request);
      return deps.backups?.status() ?? null;
    });

    api.post<{ Params: { id: string }; Body: { seed: number } }>('/admin/players/:id/seed', async (request) => {
      admin(request);
      const seed = Math.round(Number(request.body?.seed));
      if (!(seed >= 100 && seed <= 3000)) throw new HttpError(400, 'Starting Elo has to be between 100 and 3000.');
      if (!app.store.player(request.params.id)) throw new HttpError(404, "That player doesn't exist.");
      app.setSeed(request.params.id, seed);
      return { ok: true };
    });
  }, { prefix: '/api' });

  // ---- Live updates -------------------------------------------------------

  server.get('/ws', { websocket: true }, async (socket, request) => {
    // Handlers go on before any await, so a quick close isn't missed.
    let open = true;
    const send = (event: ServerEvent) => {
      if (open && socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    };
    const lobbies = () => {
      const active = app.activeLobbies();
      const live = active.filter((lobby) => lobby.matchId !== null);
      send({ type: 'lobbies', lobbies: active, predictions: Object.fromEntries(live.map((lobby) => [lobby.matchId, { until: app.betsUntil(lobby.matchId!) ?? 0, chance: app.store.match(lobby.matchId!)?.winChance ?? 0.5, bets: app.bets(lobby.matchId!) }])), now: Date.now() });
    };
    const players = () => send({ type: 'players', players: app.players() });
    const match = (m: { id: number }) => send({ type: 'match', matchId: m.id });
    const voice = () => send({ type: 'voice', members: app.voiceMembers() });
    const content = () => send({ type: 'content' });
    const ping = setInterval(() => socket.ping(), 30_000);
    const close = () => {
      open = false;
      clearInterval(ping);
      app.off('lobby', lobbies).off('bets', lobbies).off('players', players).off('match', match).off('voice', voice).off('content', content);
    };
    socket.on('close', close);
    socket.on('error', close);

    if (!sameOrigin(request) || !(await auth.user(request))) return socket.close(4401, 'Sign in first');
    if (!open) return;
    app.on('lobby', lobbies).on('bets', lobbies).on('players', players).on('match', match).on('voice', voice).on('content', content);
    lobbies();
    players();
  });

  // ---- Website ------------------------------------------------------------

  const dist = resolve(import.meta.dirname, '../../dist');
  if (existsSync(dist)) {
    await server.register(staticFiles, {
      root: dist,
      setHeaders: (reply, path) => {
        const hashed = /[\\/]assets[\\/]/.test(path);
        reply.header('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  server.setNotFoundHandler((request, reply) => {
    const page = request.method === 'GET' && request.headers.accept?.includes('text/html') && existsSync(dist);
    return page ? reply.header('Cache-Control', 'no-cache').sendFile('index.html') : reply.code(404).send({ error: 'Not found.' });
  });

  return server;
}

function sameOrigin(request: FastifyRequest): boolean {
  try {
    return new URL(request.headers.origin ?? '').host === request.headers.host;
  } catch {
    return false;
  }
}
