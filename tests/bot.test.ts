// Runs the real bot against a pretend Discord server that remembers every message, channel and voice move.

import { EventEmitter } from 'node:events';
import { Events } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LobbySettings } from '../shared/types.ts';
import { App } from '../server/app.ts';
import { turnOf, undrafted } from '../server/core/lobby.ts';
import { awards } from '../server/core/recap.ts';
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
    messages: {
      edit: async (id: string, body: any) => void messages.find((m) => m.id === id)!.edits.push(body),
      delete: async (id: string) => void (messages.find((m) => m.id === id)!.deleted = true),
    },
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
      reply: note('reply'), editReply: note('editReply'), followUp: note('followUp'), showModal: note('modal'), update: note('update'),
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
const choose = (user: string, customId: string, value: string) => discord.interact(user, 'select', { customId, values: [value] });
const command = (user: string, commandName: string, options: Record<string, string> = {}) =>
  discord.interact(user, 'command', { commandName, options: { getString: (n: string) => options[n] ?? null, getInteger: () => null, getUser: (n: string) => (options[n] ? { id: options[n] } : null) } });
const labels = (answer: any): string[] => answer.components.flatMap((row: any) => row.components.map((c: any) => c.label ?? c.placeholder));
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

/** Discord refuses a whole message over any of these. */
function expectAllowed(message: any) {
  expect((message.content ?? '').length).toBeLessThanOrEqual(2000);
  expect(message.components.length).toBeLessThanOrEqual(5);
  const ids: string[] = [];
  for (const row of message.components) {
    expect(row.components.length).toBeGreaterThan(0);
    expect(row.components.length).toBeLessThanOrEqual(5);
    for (const c of row.components) {
      if (c.custom_id) ids.push(c.custom_id);
      expect((c.custom_id ?? '').length).toBeLessThanOrEqual(100);
      if (c.label) expect(c.label.length).toBeLessThanOrEqual(80);
      if (c.options) {
        expect(c.options.length).toBeGreaterThan(0);
        expect(c.options.length).toBeLessThanOrEqual(25);
        expect(new Set(c.options.map((o: any) => o.value)).size).toBe(c.options.length);
        for (const option of c.options) expect(option.description?.length ?? 1).toBeGreaterThan(0);
      }
    }
  }
  expect(new Set(ids).size).toBe(ids.length);
  for (const embed of message.embeds ?? []) {
    expect((embed.fields ?? []).length).toBeLessThanOrEqual(25);
    for (const field of embed.fields ?? []) {
      expect(field.value.length).toBeGreaterThan(0);
      expect(field.value.length).toBeLessThanOrEqual(1024);
    }
  }
}

describe('a night run from Discord', () => {
  const as = (id: string) => ({ id, admin: false });
  /** Mika hosts with nine pretend players, and is a captain. */
  const started = async (settings: Partial<LobbySettings> = {}) => {
    const before = discord.messages.length;
    app.seen({ id: YOU, name: 'Mika', avatar: null });
    store.setSeed(YOU, 'valorant', 2000);
    const lobby = app.create(YOU, settings);
    await vi.waitFor(() => expect(discord.messages.length).toBeGreaterThan(before));
    for (const f of FRIENDS.slice(0, 9)) app.act(lobby.id, as(f.id), { type: 'join' });
    return app.act(lobby.id, as(YOU), { type: 'start' });
  };
  const live = async () => {
    let lobby = await started({ mapMethod: 'random' });
    while (lobby.status === 'drafting') lobby = app.act(lobby.id, as(lobby.captains![turnOf(lobby)!]), { type: 'pick', playerId: undrafted(lobby)[0]! });
    return lobby;
  };
  const standing = () => discord.messages.filter((m) => !m.deleted);

  it('tags people who want it when a lobby opens, and when the host asks', async () => {
    const first = app.create('kai');
    await vi.waitFor(() => expect(discord.messages).toHaveLength(1));
    expect((await press(FRIEND, first.id, 'pings')).content).toContain("You'll get tagged");
    app.act(first.id, as('kai'), { type: 'cancel' });
    expect(discord.messages).toHaveLength(1);

    const answer = await command(YOU, 'tenmans');
    expect(answer.content).toMatch(/^Your lobby is open/);
    const lobby = app.lobbyOf(YOU)!;
    expect(discord.messages.at(-1)!.body).toMatchObject({ content: `<@${FRIEND}> Mika opened a 10-man lobby. 9 more needed.`, allowedMentions: { users: [FRIEND] } });
    expect((await press(YOU, lobby.id, 'call')).content).toContain('You can ask again in 5 min');
    expect((await press(FRIEND, lobby.id, 'call')).content).toBe('Only the host can do that.');
    (app as any).called.clear();
    expect((await press(YOU, lobby.id, 'call')).content).toBe('Asked, and tagged 1 person.');
    expect(discord.messages.at(-1)!.body.content).toContain('9 more needed');

    expect((await press(FRIEND, lobby.id, 'pings')).content).toContain("won't get tagged");
    (app as any).called.clear();
    expect((await press(YOU, lobby.id, 'call')).content).toContain('Nobody has tags turned on yet');
  });

  it('catches up when things happened before the lobby message was posted', async () => {
    for (const end of ['join', 'cancel'] as const) {
      const lobby = app.create('kai');
      app.act(lobby.id, as(end === 'join' ? 'rhea' : 'kai'), { type: end });
      await vi.waitFor(() => expect(shown(discord.messages.at(-1)!)).toContain(end === 'join' ? 'Rhea' : 'Lobby cancelled'), 3000);
      if (end === 'join') app.act(lobby.id, as('kai'), { type: 'cancel' });
    }
  });

  it("tags a captain when it's their turn, and cleans up after", async () => {
    let lobby = await started();
    await vi.waitFor(() => expect(shown(discord.messages.at(-1)!)).toContain('The draft is starting'));
    const you = lobby.captains!.indexOf(YOU);
    expect(you).toBe(1); // The higher-rated captain picks second.
    const turns = () => standing().filter((m) => String(m.body.content).includes('Your turn'));
    expect(turns()).toHaveLength(0);
    lobby = app.act(lobby.id, as(lobby.captains![0]), { type: 'pick', playerId: undrafted(lobby)[0]! });
    await vi.waitFor(() => expect(turns()).toHaveLength(1));
    expect(turns()[0]!.body.content).toMatch(new RegExp(`^<@${YOU}> Your turn: pick a player\\. Time runs out <t:\\d+:R>\\.$`));
    lobby = app.act(lobby.id, as(YOU), { type: 'pick', playerId: undrafted(lobby)[0]! });
    expect(turnOf(lobby)).toBe(1); // Two picks in a row: one tag is enough.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns()).toHaveLength(1);
    lobby = app.act(lobby.id, as(YOU), { type: 'pick', playerId: undrafted(lobby)[0]! });
    await vi.waitFor(() => expect(turns()).toHaveLength(0));
    while (lobby.status === 'drafting') lobby = app.act(lobby.id, as(lobby.captains![turnOf(lobby)!]), { type: 'pick', playerId: undrafted(lobby)[0]! });
    await vi.waitFor(() => expect(turns().map((m) => m.body.content).join()).toContain('ban a map'));
    app.act(lobby.id, as(YOU), { type: 'cancel' });
    await vi.waitFor(() => expect(turns()).toHaveLength(0));
  });

  it('swaps a player from the host tools, and moves the stand-in to the right channel', async () => {
    discord.sitIn(YOU, LOUNGE);
    discord.sitIn(FRIEND, LOUNGE);
    const lobby = await live();
    await vi.waitFor(() => expect(discord.voice.get(YOU)!.channelId).not.toBe(LOUNGE));
    await vi.waitFor(() => expect(shown(discord.messages[0]!)).toContain('Host tools'), 3000);
    expect((await press(FRIEND, lobby.id, 'host')).content).toBe('Only the host can do that.');

    const menu = await press(YOU, lobby.id, 'host');
    expect(menu).toMatchObject({ type: 'reply', flags: 64 });
    expect(labels(menu)).toEqual(['Swap a player', 'Back to the lobby', 'Cancel the lobby']);
    const leaving = await press(YOU, lobby.id, 'swap');
    const out = lobby.teams[lobby.teams[0].includes(YOU) ? 1 : 0][2]!;
    expect(leaving.components[0].components[0].options).toHaveLength(10);
    const coming = await choose(YOU, leaving.components[0].components[0].custom_id, out);
    for (const message of [menu, leaving, coming]) expectAllowed(message);
    // In voice, so they're at the top, even though they have never played.
    expect(coming.components[0].components[0].options[0]).toMatchObject({ label: 'Jules', value: FRIEND, description: 'In voice · 1000 Elo' });
    const done = await choose(YOU, coming.components[0].components[0].custom_id, FRIEND);
    expect(done).toMatchObject({ type: 'update', components: [] });
    const team = app.lobby(lobby.id).teams.findIndex((ids) => ids.includes(FRIEND));
    expect(team).toBe(lobby.teams.findIndex((ids) => ids.includes(out)));
    await vi.waitFor(() => expect(discord.messages.at(-1)!.body.content).toMatch(new RegExp(`^<@${FRIEND}> you take \\w+'s place on Team `)));
    await vi.waitFor(() => expect(discord.channels.get(discord.voice.get(FRIEND)!.channelId!).name).toMatch(/^Team /));
    expect(discord.voice.get(FRIEND)!.channelId).not.toBe(discord.voice.get(YOU)!.channelId);
  });

  it('starts over or cancels from the host tools', async () => {
    const lobby = await started();
    expect((await press(YOU, lobby.id, 'hostreset')).content).toContain('back in the lobby');
    expect(app.lobby(lobby.id)).toMatchObject({ status: 'open', teams: [[], []] });
    expect((await press(FRIEND, lobby.id, 'hostcancel')).content).toBe('Only the host can do that.');
    expect((await press(YOU, lobby.id, 'hostcancel')).content).toContain('cancelled');
    expect(app.activeLobbies()).toEqual([]);
  });

  it('takes predictions while they are open, and says who called it', async () => {
    const lobby = await live();
    const you = lobby.teams[0].includes(YOU) ? 0 : 1;
    await vi.waitFor(() => expect(shown(discord.messages[0]!)).toContain('Team Mika wins, pays'), 3000);
    expect((await press(YOU, lobby.id, 'bet', `${you}:${lobby.matchId}`)).content).toContain("You're playing in this one");
    const menu = await press(FRIEND, lobby.id, 'bet', `${you}:${lobby.matchId}`);
    expectAllowed(menu);
    expect(menu.content).toContain('You have **1,000 points**');
    expect(labels(menu)).toEqual(['50', '100', '250', '500', 'All 1,000']);
    const placed = await discord.interact(FRIEND, 'button', { customId: menu.components[0].components[2].custom_id });
    expect(placed).toMatchObject({ type: 'update', components: [] });
    expect(placed.content).toMatch(/^\*\*250\*\* on \*\*Team Mika\*\*\. You get \d+ back/);
    await vi.waitFor(() => expect(shown(discord.messages[0]!)).toContain(`<@${FRIEND}> 250`), 3000);
    const again = await press(FRIEND, lobby.id, 'bet', `${1 - you}:${lobby.matchId}`);
    expect(again.content).toContain('You have 250 on Team Mika. This replaces it.');
    expect(labels(again).at(-1)).toBe('All 1,000');
    await discord.interact(FRIEND, 'button', { customId: again.components[0].components[4].custom_id });
    expect(app.bets(lobby.matchId!)).toMatchObject([{ playerId: FRIEND, team: 1 - you, stake: 1000 }]);

    app.act(lobby.id, as(lobby.captains![0]), { type: 'report', score: you === 0 ? [13, 4] : [4, 13] });
    app.act(lobby.id, as(lobby.captains![1]), { type: 'confirm' });
    await vi.waitFor(() => expect(discord.messages.map(shown).join()).toContain(`Wrong: <@${FRIEND}> **-1000**`));
    const board = await command(FRIEND, 'predictions');
    expect(board.embeds[0]).toMatchObject({ description: expect.stringContaining('**100** 0 right, 1 wrong'), footer: { text: 'You have 100 points' } });
    expect((await press(FRIEND, lobby.id, 'bet', `0:${lobby.matchId}`)).content).toBe('This lobby is closed.');
  });

  it('shows two people next to each other', async () => {
    const answer = await command(YOU, 'versus', { player: FRIEND });
    expect(answer.content).toBe("One of them hasn't used Tenmans yet.");
    await press(FRIEND, 'x', 'pings');
    expect((await command(YOU, 'versus', { player: FRIEND })).embeds[0]).toMatchObject({ title: 'Mika 0–0 Jules', description: "They haven't played against each other yet." });
    expect((await command(YOU, 'versus', { player: YOU })).content).toBe('Pick two different players.');
  });

  it('posts the night recap where they played, and replaces it if they play on', async () => {
    const night = (matches: number[]) => {
      const games = matches.map((id) => store.match(id)!);
      app.emit('night', { matches: games, awards: awards(games, 'night') });
    };
    for (let i = 0; i < 2; i++) {
      const lobby = await live();
      app.act(lobby.id, as(lobby.captains![0]), { type: 'report', score: [13, 4] });
      app.act(lobby.id, as(lobby.captains![1]), { type: 'confirm' });
    }
    const recaps = () => standing().filter((m) => shown(m).includes('Night recap'));
    night([1]);
    await vi.waitFor(() => expect(recaps()).toHaveLength(1));
    await vi.waitFor(() => expect(store.setting('recapMessage')).not.toBeNull());
    night([1, 2]);
    await vi.waitFor(() => expect(recaps().map(shown).join()).toContain('Night recap: 2 games'));
    expect(recaps()).toHaveLength(1);
    expectAllowed(recaps()[0]!.body);
    expect(shown(recaps()[0]!)).toContain('https://example.test/nights/1');
    app.emit('act', { id: 'a', name: 'V26 Act VI', start: 0, end: 1 }, store.ladder('valorant', 0, Date.now() + 1), awards([store.match(1)!], 'act'));
    await vi.waitFor(() => expect(standing().map(shown).join()).toContain('V26 Act VI is over'));
    expectAllowed(standing().at(-1)!.body);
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
      for (const message of discord.messages) for (const body of [message.body, ...message.edits]) if (body.components) expectAllowed(body);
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
