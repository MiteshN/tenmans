// Runs the real bot against a pretend Discord server that remembers every message, channel and voice move.

import { EventEmitter } from 'node:events';
import { Events } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LobbySettings } from '../shared/types.ts';
import { App } from '../server/app.ts';
import { Store } from '../server/db.ts';
import { DiscordBot } from '../server/discord/bot.ts';
import { addFriends, FRIENDS, PretendStats, step } from '../server/pretend.ts';
import { GameContent } from '../server/stats/content.ts';
import { StatsError } from '../server/stats/provider.ts';

const YOU = '100000000000000001';
const FRIEND = '100000000000000002';
const LOUNGE = 'lounge';
const real = (id: string) => /^\d+$/.test(id);

type Sent = { id: string; body: any; edits: any[]; deleted: boolean };

/** Only the parts of discord.js the bot uses. */
function fakeDiscord() {
  const client: any = new EventEmitter();
  const messages: Sent[] = [];
  const names: string[] = [];
  const voice = new Map<string, { id: string; channelId: string | null; member: any; setChannel: (id: string) => Promise<void> }>();
  const channels = new Map<string, any>();
  const text = {
    id: 'text', isTextBased: () => true, isVoiceBased: () => false, isDMBased: () => false,
    send: async (body: any) => {
      const sent: Sent & { delete: () => Promise<void> } = { id: `m${messages.length}`, body, edits: [], deleted: false, delete: async () => void (sent.deleted = true) };
      messages.push(sent);
      return sent;
    },
    messages: { edit: async (id: string, body: any) => void messages.find((m) => m.id === id)!.edits.push(body) },
  };
  channels.set('text', text);
  const addVoice = (id: string, name: string) => {
    names.push(name);
    const channel = {
      id, name, parentId: 'category', isTextBased: () => true, isVoiceBased: () => true,
      get members() {
        return new Map([...voice.values()].filter((s) => s.channelId === id).map((s) => [s.id, { voice: s }]));
      },
      delete: async () => void channels.delete(id),
    };
    channels.set(id, channel);
    return channel;
  };
  addVoice(LOUNGE, 'Lounge');
  const members = new Map(
    [[YOU, 'Mika'], [FRIEND, 'Jules']].map(([id, name]) => [
      id!, { id, displayName: name, displayAvatarURL: () => 'a.webp', permissions: { has: () => false }, roles: { cache: new Map() }, user: { bot: false } },
    ]),
  );
  const guild = {
    id: 'guild', name: 'Test server', afkChannelId: null, commands: { set: async () => {} },
    members: { cache: members, fetch: async (id: any) => members.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Member'), { code: 10007 })) },
    voiceStates: { cache: voice },
    channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null, create: async ({ name }: { name: string }) => addVoice(`v${names.length}`, name) },
  };
  Object.assign(client, { guilds: { cache: new Map([['guild', guild]]) }, login: async () => void setTimeout(() => client.emit(Events.ClientReady)), destroy: async () => {} });
  const sitIn = (id: string, channelId: string | null) => {
    voice.set(id, { id, channelId, member: members.get(id), setChannel: async (to) => sitIn(id, to) });
    client.emit(Events.VoiceStateUpdate);
  };
  /** Someone clicks, types or submits. Resolves with everything the bot answered. */
  const interact = async (user: string, kind: 'button' | 'select' | 'modal' | 'command', over: Record<string, unknown>) => {
    const answers: any[] = [];
    const note = (type: string) => async (body?: any) => void answers.push({ type, ...(typeof body === 'string' ? { content: body } : body) });
    const interaction: any = {
      guildId: 'guild', user: { id: user }, channel: text, deferred: false, replied: false, isRepliable: () => true,
      isChatInputCommand: () => kind === 'command', isMessageComponent: () => kind === 'button' || kind === 'select',
      isModalSubmit: () => kind === 'modal', isStringSelectMenu: () => kind === 'select',
      reply: note('reply'), editReply: note('editReply'), followUp: note('followUp'), showModal: note('modal'),
      deferReply: async () => void (interaction.deferred = true),
      deferUpdate: async () => void answers.push({ type: 'nothing' }),
      ...over,
    };
    await (client.listeners(Events.InteractionCreate)[0] as any)(interaction);
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    return answers.at(-1);
  };
  return { client, messages, voice, channels, names, sitIn, interact };
}

let discord: ReturnType<typeof fakeDiscord>;
let store: Store;
let app: App;
let bot: DiscordBot;

beforeEach(async () => {
  store = new Store(':memory:');
  const stats = new PretendStats(-1, () => null);
  stats.account = async (name, tag) => {
    if (name === 'Typo') throw new StatsError(`Couldn't find ${name}#${tag}.`);
    return { puuid: `real-${name}`, handle: `${name}#${tag}`, region: 'na' };
  };
  stats.rank = async () => ({ tier: 20, rr: 21, peakTier: 21 });
  const content = new GameContent(store, stats);
  app = new App(store, stats, content);
  stats.app = app;
  addFriends(store, content, Date.now());
  discord = fakeDiscord();
  bot = new DiscordBot({ token: 't', clientId: 'c', clientSecret: 's', guildId: 'guild', channelId: 'text', adminRoleId: null }, 'https://example.test');
  (bot as any).client = discord.client;
  await bot.start(app);
});
afterEach(() => bot.stop());

const press = (user: string, lobbyId: string, action: string, arg = '') => discord.interact(user, 'button', { customId: `tm|${lobbyId}|${action}|${arg}` });
const type = (user: string, customId: string, riotId: string) => discord.interact(user, 'modal', { customId, fields: { getTextInputValue: () => riotId } });
const command = (user: string, commandName: string, options: Record<string, string> = {}) =>
  discord.interact(user, 'command', { commandName, options: { getString: (n: string) => options[n] ?? null, getInteger: () => null, getUser: () => null } });
const shown = (message: Sent) => JSON.stringify(message.edits.at(-1) ?? message.body);

describe('someone who has only ever used Discord', () => {
  it('is asked for their Riot ID when they join, and only until they link it', async () => {
    const lobby = app.create('kai');
    await vi.waitFor(() => expect(discord.messages).toHaveLength(1));
    const answer = await press(YOU, lobby.id, 'join');
    expect(app.lobby(lobby.id).members).toContain(YOU); // The spot is theirs before they link.
    expect(answer).toMatchObject({ type: 'reply', flags: 64 });
    expect(answer.content).toContain("What's your Riot ID?");
    await vi.waitFor(() => expect(shown(discord.messages[0]!)).toContain('No Riot ID yet'), 3000);

    const { custom_id } = answer.components[0].components[0];
    const form = await discord.interact(YOU, 'button', { customId: custom_id });
    expect(form).toMatchObject({ type: 'modal', title: 'Link your Riot ID' });
    expect(await type(YOU, form.customId, 'nonsense')).toMatchObject({ type: 'editReply', content: expect.stringContaining('Name#TAG') });
    const wrong = await type(YOU, form.customId, 'Typo#NA1');
    expect(wrong.content).toBe("Couldn't find Typo#NA1.");
    expect(wrong.components[0].components[0]).toMatchObject({ label: 'Try again', custom_id });
    expect((await type(YOU, form.customId, 'Mika#ONE 1')).content).toMatch(/^Linked Mika#ONE 1 \(Diamond 3\)\. You're at 1\d{3} Elo\.$/);
    await vi.waitFor(() => expect(shown(discord.messages[0]!)).not.toContain('No Riot ID yet'), 3000);

    await press(YOU, lobby.id, 'leave');
    expect(await press(YOU, lobby.id, 'join')).toEqual({ type: 'nothing' });
  });

  it('is asked when they open the lobby themselves', async () => {
    expect((await command(YOU, 'tenmans')).content).toMatch(/^Your lobby is open\.[^]*What's your Riot ID\?/);
    await command(YOU, 'link', { 'riot-id': 'Mika#NA1' });
    expect((await command(YOU, 'tenmans')).content).toBe("You already had a lobby open, so I've moved it here.");
  });

  it('is only added from voice once they play', async () => {
    const lobby = app.create('kai');
    await vi.waitFor(() => expect(discord.messages).toHaveLength(1));
    for (const id of [YOU, FRIEND]) discord.sitIn(id, LOUNGE);
    await vi.waitFor(() => expect(app.voiceMembers()).toEqual([YOU, FRIEND]));
    expect((await press(FRIEND, lobby.id, 'fill')).content).toBe('Only the host can do that.');
    expect(app.fillFromVoice(lobby.id, { id: 'kai', admin: false })).toBe(0);
    await app.linkRiot(YOU, 'Mika#NA1');
    expect(app.fillFromVoice(lobby.id, { id: 'kai', admin: false })).toBe(1);
    expect(app.lobby(lobby.id).members).toEqual(['kai', YOU]); // Not the friend who only came to talk.
  });
});

describe('test mode', () => {
  const night = async (settings: Partial<LobbySettings>) => {
    app.seen({ id: YOU, name: 'Mika', avatar: null });
    app.seen({ id: FRIEND, name: 'Jules', avatar: null });
    await app.linkRiot(YOU, 'Mika#NA1');
    discord.sitIn(YOU, LOUNGE);
    discord.sitIn(FRIEND, LOUNGE);
    let lobby = app.create(YOU, settings);
    app.act(lobby.id, { id: FRIEND, admin: false }, { type: 'join' });
    let started = false;
    for (let i = 0; i < 200 && !['finished', 'cancelled'].includes(lobby.status); i++) {
      if (lobby.status === 'open' && lobby.members.length === 10 && !started) {
        started = true;
        app.act(lobby.id, { id: YOU, admin: false }, { type: 'start' });
      } else if (lobby.status === 'live') {
        await vi.waitFor(() => expect(discord.voice.get(YOU)!.channelId).not.toBe(LOUNGE));
        expect(discord.names.slice(1)).toHaveLength(2);
        for (const id of [YOU, FRIEND]) {
          const team = lobby.teams[0].includes(id) ? 0 : 1;
          const name = app.players().find((p) => p.id === lobby.captains![team])!.name;
          expect(discord.channels.get(discord.voice.get(id)!.channelId!).name).toBe(`Team ${name}`);
        }
        step(app, lobby, real, -1);
        await new Promise((resolve) => setTimeout(resolve, 5));
      } else step(app, lobby, real, -1);
      // Everyone counts as pretend for picking, so a real captain can't hold up the test.
      const now = app.activeLobbies().find((l) => l.id === lobby.id);
      if (!now) break;
      if (now.status !== 'open' && now.status !== 'live') step(app, now, () => false, -1);
      lobby = app.activeLobbies().find((l) => l.id === lobby.id) ?? lobby;
    }
  };

  for (const settings of [{ mode: 'captains' }, { mode: 'balanced', bestOf: 3 }] as const) {
    it(`plays a whole night in Discord (${settings.mode}, best of ${'bestOf' in settings ? settings.bestOf : 1})`, async () => {
      // Voting ends on a timer, so lock it instead.
      const lock = setInterval(() => app.activeLobbies().filter((l) => l.status === 'voting').forEach((l) => app.act(l.id, { id: YOU, admin: true }, { type: 'lock' })), 1);
      await night(settings);
      clearInterval(lock);
      expect(app.activeLobbies()).toHaveLength(0);
      await vi.waitFor(() => expect(discord.voice.get(YOU)!.channelId).toBe(LOUNGE));
      await vi.waitFor(() => expect([...discord.channels.keys()].sort()).toEqual([LOUNGE, 'text']));
      expect(discord.voice.get(FRIEND)!.channelId).toBe(LOUNGE);
      await vi.waitFor(() => expect(discord.messages.map(shown).join()).toMatch(/wins 1[34]-/), 3000);

      const everything = JSON.stringify(discord.messages);
      const mentioned = new Set([...everything.matchAll(/<@([^>]+)>/g)].map((m) => m[1]));
      expect([...mentioned].sort()).toEqual([YOU, FRIEND]);
      for (const message of discord.messages) for (const id of message.body.allowedMentions?.users ?? []) expect(real(id)).toBe(true);
      expect(everything).toContain('*(pretend)*');
      // You linked, so your stats come in with the scoreboard.
      // Your friend never linked, but has played now, so voice adds you both.
      expect(app.fillFromVoice(app.create('kai').id, { id: 'kai', admin: false })).toBe(2);
      expect(store.match(1)!.lines.find((line) => line.playerId === YOU)!.kills).not.toBeNull();
    });
  }

  it('gives a real person a pretend player\'s spot', async () => {
    const lobby = app.create('kai');
    for (const f of FRIENDS.filter((f) => f.id !== 'kai').slice(0, 9)) app.act(lobby.id, { id: f.id, admin: false }, { type: 'join' });
    app.seen({ id: YOU, name: 'Mika', avatar: null });
    app.act(lobby.id, { id: YOU, admin: false }, { type: 'join' });
    expect(app.lobby(lobby.id).members.indexOf(YOU)).toBe(10);
    step(app, app.lobby(lobby.id), real, -1);
    expect(app.lobby(lobby.id).members.indexOf(YOU)).toBe(9);
    expect(app.lobby(lobby.id).members).toHaveLength(10);
  });
});
