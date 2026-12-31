// Discord login. Only members of the Discord server get a session.

import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { App } from '../app.ts';
import type { Community, Member } from '../community.ts';

const SESSION_COOKIE = 'tenmans_session';
const STATE_COOKIE = 'tenmans_login';
const SESSION_DAYS = 60;
const MEMBER_CACHE_MS = 60_000;

export type AuthOptions =
  | { mode: 'discord'; clientId: string; clientSecret: string; publicUrl: string }
  /** Local demo: pick who to be. Never available on a real server. */
  | { mode: 'demo'; defaultUser: string };

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export class Auth {
  private app: App;
  private community: Community;
  private options: AuthOptions;
  private secure: boolean;
  private members = new Map<string, { member: Member | null; until: number }>();

  constructor(app: App, community: Community, options: AuthOptions) {
    this.app = app;
    this.community = community;
    this.options = options;
    this.secure = options.mode === 'discord' && options.publicUrl.startsWith('https:');
  }

  /** The signed-in member, or null. Leaving the Discord server ends access within a minute. */
  async user(request: FastifyRequest): Promise<Member | null> {
    const token = request.cookies[SESSION_COOKIE];
    const id = token ? this.app.store.sessionPlayer(hash(token)) : null;
    if (!id) return null;
    const cached = this.members.get(id);
    if (cached && cached.until > Date.now()) return cached.member;
    const member = await this.community.member(id);
    this.members.set(id, { member, until: Date.now() + MEMBER_CACHE_MS });
    if (member) this.app.seen(member);
    return member;
  }

  private signIn(reply: FastifyReply, playerId: string) {
    const token = randomBytes(32).toString('base64url');
    const maxAge = SESSION_DAYS * 24 * 60 * 60;
    this.app.store.createSession(hash(token), playerId, Date.now() + maxAge * 1000);
    reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: this.secure, maxAge });
  }

  register(server: FastifyInstance) {
    const options = this.options;

    server.post('/auth/logout', async (request, reply) => {
      const token = request.cookies[SESSION_COOKIE];
      if (token) this.app.store.deleteSession(hash(token));
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true };
    });

    if (options.mode === 'demo') {
      server.get<{ Querystring: { as?: string } }>('/auth/login', async (request, reply) => {
        const id = request.query.as ?? options.defaultUser;
        if (!this.app.store.player(id)) return reply.redirect('/');
        this.signIn(reply, id);
        return reply.redirect('/');
      });
      return;
    }

    const redirectUri = `${options.publicUrl}/auth/callback`;

    server.get<{ Querystring: { next?: string } }>('/auth/login', async (request, reply) => {
      const state = randomBytes(16).toString('base64url');
      const next = safePath(request.query.next);
      reply.setCookie(STATE_COOKIE, `${state}|${next}`, { path: '/auth', httpOnly: true, sameSite: 'lax', secure: this.secure, maxAge: 600 });
      const query = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'identify',
        state,
        prompt: 'none',
      });
      return reply.redirect(`https://discord.com/oauth2/authorize?${query}`);
    });

    server.get<{ Querystring: { code?: string; state?: string } }>('/auth/callback', async (request, reply) => {
      const cookie = request.cookies[STATE_COOKIE] ?? '';
      const [state, next] = [cookie.slice(0, cookie.indexOf('|')), cookie.slice(cookie.indexOf('|') + 1)];
      reply.clearCookie(STATE_COOKIE, { path: '/auth' });
      if (!request.query.code || !state || state !== request.query.state) return reply.redirect('/?login=failed');
      try {
        const tokens = await discord('/oauth2/token', {
          method: 'POST',
          body: new URLSearchParams({
            client_id: options.clientId,
            client_secret: options.clientSecret,
            grant_type: 'authorization_code',
            code: request.query.code,
            redirect_uri: redirectUri,
          }),
        });
        const user = await discord('/users/@me', { headers: { Authorization: `Bearer ${tokens.access_token}` } });
        const member = await this.community.member(user.id);
        if (!member) return reply.redirect('/?login=not-member');
        this.app.seen(member);
        this.signIn(reply, member.id);
        return reply.redirect(safePath(next));
      } catch (error) {
        request.log.warn(error, 'Discord login failed');
        return reply.redirect('/?login=failed');
      }
    });
  }
}

/** Only paths on this site, so a login link can't send people elsewhere. */
export function safePath(path: string | undefined): string {
  return path && /^\/(?![/\\])[\w\-./]*$/.test(path) ? path : '/';
}

async function discord(path: string, init: RequestInit): Promise<any> {
  const response = await fetch(`https://discord.com/api/v10${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Discord answered ${response.status} for ${path}`);
  return response.json();
}
