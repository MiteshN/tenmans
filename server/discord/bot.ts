// The Discord bot: slash commands, the live lobby message, results and voice channels.

import {
  ApplicationCommandOptionType,
  ChannelType,
  Client,
  ComponentType,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  TextInputStyle,
  type ApplicationCommandDataResolvable,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildMember,
  type GuildTextBasedChannel,
  type Interaction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { BestOf, Lobby, LobbySettings, MatchSummary, Mode, Side, TeamIndex } from '../../shared/types.ts';
import type { App } from '../app.ts';
import type { Community, Member } from '../community.ts';
import type { Config } from '../config.ts';
import { currentMap, LOBBY_SIZE, LobbyError, mapStep, standIns, starters, teamOf, turnOf } from '../core/lobby.ts';
import { StatsError } from '../stats/provider.ts';
import {
  actMessage,
  betPlaced,
  customId,
  hostMenu,
  isDiscordId,
  ladderMessage,
  lobbyMessage,
  nextFormat,
  nightMessage,
  parseCustomId,
  predictorsMessage,
  rankMessage,
  resultMessage,
  riotIdProblem,
  riotIdPrompt,
  stakeMenu,
  versusMessage,
  whoComesIn,
  whoLeaves,
  type Message,
} from './panel.ts';

/** Discord allows about one edit a second per channel. */
const EDIT_EVERY_MS = 1_200;
/** How long a tag stays in the channel. Calls for players stay longer, so late readers can see what it was. */
const PING_MS = 5 * 60_000;
const CALL_MS = 60 * 60_000;

type VoiceSplit = { home: string; channels: [string, string] };
type Posted = { id: string; delete: () => Promise<unknown> };

const COMMANDS: ApplicationCommandDataResolvable[] = [
  {
    name: 'tenmans',
    description: 'Open a 10-man lobby in this channel',
    options: [
      {
        name: 'teams',
        description: 'How teams get made',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'Captains draft', value: 'captains' },
          { name: 'Auto-balanced', value: 'balanced' },
        ],
      },
      {
        name: 'length',
        description: 'How many maps to play with the same teams',
        type: ApplicationCommandOptionType.Integer,
        choices: [
          { name: 'One map', value: 1 },
          { name: 'Best of 3', value: 3 },
          { name: 'Best of 5', value: 5 },
        ],
      },
    ],
  },
  {
    name: 'link',
    description: 'Link your Riot ID so your rank and scoreboards show up',
    options: [{ name: 'riot-id', description: 'Like Name#TAG', type: ApplicationCommandOptionType.String, required: true }],
  },
  {
    name: 'rank',
    description: "Show someone's Elo",
    options: [{ name: 'player', description: 'Leave empty for yourself', type: ApplicationCommandOptionType.User }],
  },
  {
    name: 'ladder',
    description: 'Show the top 10',
    options: [
      {
        name: 'period',
        description: 'This act or all time',
        type: ApplicationCommandOptionType.String,
        choices: [
          { name: 'This act', value: 'act' },
          { name: 'All time', value: 'all' },
        ],
      },
    ],
  },
  {
    name: 'versus',
    description: 'Show how two players do with and against each other',
    options: [
      { name: 'player', description: 'Who to compare with', type: ApplicationCommandOptionType.User, required: true },
      { name: 'other', description: 'Leave empty for yourself', type: ApplicationCommandOptionType.User },
    ],
  },
  {
    name: 'predictions',
    description: 'Show who calls the winners best, and how many points you have',
  },
];

export class DiscordBot implements Community {
  private client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    allowedMentions: { parse: [] },
  });
  private config: Config['discord'];
  private siteUrl: string;
  private app!: App;
  private guild!: Guild;
  /** Set while a command opens a lobby, because it posts the message itself. */
  private openingHere = false;
  /** Voice changes run one after another, so two clicks can't create four channels. */
  private voiceWork: Promise<unknown> = Promise.resolve();
  private edits = new Map<string, { latest: Lobby; timer: NodeJS.Timeout | null; last: number; shown: string }>();
  /** The message tagging the captain on the clock, per lobby. */
  private nudges = new Map<string, Promise<Posted | null>>();
  private timers = new Set<NodeJS.Timeout>();

  constructor(config: Config['discord'], siteUrl: string) {
    this.config = config;
    this.siteUrl = siteUrl;
  }

  get name() {
    return this.guild.name;
  }

  async start(app: App) {
    this.app = app;
    const ready = new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
    this.client.on(Events.Error, (error) => console.error('Discord error:', error));
    await this.client.login(this.config.token);
    await ready;
    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (!guild) throw new Error("The bot isn't in the Discord server from DISCORD_GUILD_ID. Invite it first.");
    this.guild = guild;
    await guild.commands.set(COMMANDS);

    this.client.on(Events.InteractionCreate, (interaction) => void this.handle(interaction));
    this.client.on(Events.VoiceStateUpdate, () => void this.syncVoice());
    app.on('lobby', (lobby, previous) => void this.onLobby(lobby, previous).catch(logged('update the lobby')));
    // Someone linked their Riot ID, or changed their name.
    app.on('players', () => app.activeLobbies().filter((lobby) => lobby.status === 'open').forEach((lobby) => this.queueEdit(lobby)));
    app.on('bets', (matchId) => app.activeLobbies().filter((lobby) => lobby.matchId === matchId).forEach((lobby) => this.queueEdit(lobby)));
    app.on('night', (night) => void this.postNight(nightMessage(night, this.card, this.siteUrl), night.matches).catch(logged('post the night recap')));
    app.on('act', (act, ladder, awards) => void this.postNews(actMessage(act, ladder, awards, this.card, this.siteUrl)).catch(logged('post the act recap')));
    app.on('match', (match, kind) => {
      if (kind === 'finished') void this.postResult(match).catch(logged('post the result'));
    });
    await this.syncVoice();
    // Pick up where we left off after a restart.
    for (const lobby of app.activeLobbies()) {
      this.queueEdit(lobby);
      this.refreshWhenBetsClose(lobby);
    }
  }

  async stop() {
    this.timers.forEach(clearTimeout);
    await this.client.destroy();
  }

  // ---- Members ------------------------------------------------------------

  async member(id: string): Promise<Member | null> {
    try {
      return this.toMember(await this.guild.members.fetch(id));
    } catch (error) {
      // 10007 unknown member, 10013 unknown user: not in the server.
      if ([10007, 10013].includes((error as { code?: number }).code ?? 0)) return null;
      throw error;
    }
  }

  private toMember(member: GuildMember): Member {
    return {
      id: member.id,
      name: member.displayName,
      avatar: member.displayAvatarURL({ extension: 'webp', size: 128 }),
      admin:
        member.permissions.has(PermissionFlagsBits.ManageGuild) ||
        (this.config.adminRoleId !== null && member.roles.cache.has(this.config.adminRoleId)),
    };
  }

  private async syncVoice() {
    const inVoice = [...this.guild.voiceStates.cache.values()].filter((s) => s.channelId && s.channelId !== this.guild.afkChannelId);
    const unknown = inVoice.filter((state) => !state.member).map((state) => state.id);
    if (unknown.length > 0) await this.guild.members.fetch({ user: unknown }).catch(logged('load voice members'));
    const members = inVoice.map((state) => this.guild.members.cache.get(state.id)).filter((m) => m && !m.user.bot) as GuildMember[];
    for (const member of members) this.app.seen(this.toMember(member));
    const ids = members.map((member) => member.id).sort();
    if (ids.join() !== this.app.voiceMembers().sort().join()) this.app.setVoice(ids);
  }

  // ---- Lobby message ------------------------------------------------------

  private async onLobby(lobby: Lobby, previous: Lobby | null) {
    if (previous === null && !this.openingHere && this.config.channelId) {
      // Opened on the website: announce it in the configured channel.
      const channel = await this.channel(this.config.channelId);
      if (channel) {
        await this.postPanel(lobby, channel);
        // People may have joined, or even started, before the message was there to edit.
        this.queueEdit(this.app.store.lobby(lobby.id) ?? lobby);
        await this.announce(lobby.id);
        return;
      }
    }
    this.queueEdit(lobby);
    this.nudgeCaptain(lobby, previous);

    if (previous?.status === 'open' && (lobby.status === 'drafting' || lobby.status === 'voting')) {
      const first = lobby.status === 'drafting' ? this.card(lobby.captains![turnOf(lobby)!])?.name : null;
      await this.ping(lobby, starters(lobby), first ? `The draft is starting. ${first} picks first.` : 'Vote for the teams.');
    }
    if (previous && previous.status !== 'open' && lobby.status !== 'open' && lobby.status !== 'cancelled') await this.welcomeStandIns(lobby, previous);
    if (lobby.status === 'live' && previous?.status === 'live' && lobby.matchId !== previous.matchId && previous.matchId !== null) {
      const attackers = this.card(lobby.captains?.[lobby.startSide === 'attack' ? 0 : 1] ?? '')?.name;
      await this.ping(lobby, lobby.teams.flat(), `Next up is map ${currentMap(lobby) + 1}: **${lobby.map}**. Team ${attackers} attacks first.`);
    }
    if (lobby.status === 'live' && lobby.matchId !== previous?.matchId) this.refreshWhenBetsClose(lobby);
    if (lobby.status === 'live' && previous?.status !== 'live') await this.splitVoice(lobby);
    if (previous?.status === 'live' && lobby.status !== 'live') await this.mergeVoice(lobby.id);
  }

  private needsRiotId = (id: string) => this.app.stats.enabled && !this.card(id)?.riot;

  private card = (id: string) => this.app.players().find((player) => player.id === id);

  private panel(lobby: Lobby) {
    const cards = new Map(this.app.players().map((player) => [player.id, player]));
    const until = this.betsUntil(lobby);
    return lobbyMessage(lobby, (id) => cards.get(id), this.siteUrl, {
      canLink: this.app.stats.enabled,
      bets: lobby.matchId === null ? [] : this.app.bets(lobby.matchId),
      betsUntil: until !== null && until > Date.now() ? until : null,
    });
  }

  private betsUntil(lobby: Lobby): number | null {
    return lobby.status === 'live' && lobby.matchId !== null ? this.app.betsUntil(lobby.matchId) : null;
  }

  /** Takes the prediction buttons away in time. */
  private refreshWhenBetsClose({ id, matchId, ...lobby }: Lobby) {
    const until = this.betsUntil({ id, matchId, ...lobby });
    if (until === null || until < Date.now()) return;
    this.later(until - Date.now() + 500, () => {
      const now = this.app.activeLobbies().find((active) => active.id === id);
      if (now?.matchId === matchId) this.queueEdit(now);
    });
  }

  private later(ms: number, work: () => void) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      work();
    }, ms);
    timer.unref();
    this.timers.add(timer);
  }

  /** Tags a captain when it becomes their turn, and takes that away once it isn't. */
  private nudgeCaptain(lobby: Lobby, previous: Lobby | null) {
    const captain = (of: Lobby | null) => {
      const turn = of && turnOf(of);
      return turn === null ? null : `${of!.status} ${of!.captains![turn]}`;
    };
    const now = captain(lobby);
    if (now === captain(previous)) return;
    const old = this.nudges.get(lobby.id);
    this.nudges.delete(lobby.id);
    void old?.then((message) => message?.delete()).catch(() => {});
    // The message that starts the draft already tags everyone.
    if (now === null || previous?.status === 'open') return;
    const id = lobby.captains![turnOf(lobby)!];
    const what = lobby.status === 'drafting' ? 'pick a player' : lobby.status === 'side' ? `choose your side on ${lobby.map}` : mapStep(lobby) === 'pick' ? 'pick a map' : 'ban a map';
    if (isDiscordId(id)) this.nudges.set(lobby.id, this.say(lobby, [id], `Your turn: ${what}. Time runs out <t:${Math.ceil(lobby.deadline! / 1000)}:R>.`, PING_MS).catch(() => null));
  }

  /** Someone took another player's place. They need to know, and need to be in the right channel. */
  private async welcomeStandIns(lobby: Lobby, previous: Lobby) {
    const before = starters(previous);
    for (const id of starters(lobby).filter((member) => !before.includes(member))) {
      const out = before.find((member) => !starters(lobby).includes(member));
      const team = teamOf(lobby, id);
      const where = team === null ? '' : ` on Team ${this.card(lobby.captains![team])?.name}`;
      const who = isDiscordId(id) ? 'you take' : `${this.card(id)?.name} takes`;
      await this.ping(lobby, [id], `${who} ${this.card(out ?? '')?.name}'s place${where}.`);
      if (team !== null) await this.inTurn(() => this.moveIn(lobby.id, id, team));
    }
  }

  /** Tags everyone who asked for it about a new lobby. */
  private async announce(lobbyId: string) {
    const lobby = this.app.activeLobbies().find((active) => active.id === lobbyId);
    const missing = LOBBY_SIZE - (lobby?.members.length ?? LOBBY_SIZE);
    const ids = this.app.wantPings().filter(isDiscordId);
    if (!lobby || lobby.status !== 'open' || missing <= 0 || ids.length === 0) return;
    this.app.markCalled(lobby.id);
    await this.say(lobby, ids, `${this.card(lobby.hostId)?.name} opened a 10-man lobby. ${missing} more needed.`, CALL_MS);
  }

  async callPlayers(lobby: Lobby, ids: string[], missing: number): Promise<void> {
    const sent = await this.say(lobby, ids, `${missing} more needed for a 10-man. Press Join on the lobby above.`, CALL_MS);
    if (!sent) throw new LobbyError("This lobby isn't posted in Discord, so there's nobody to ask.");
  }

  private async openHere(channel: GuildTextBasedChannel, open: () => Lobby) {
    let lobby: Lobby;
    this.openingHere = true;
    try {
      lobby = open();
    } finally {
      this.openingHere = false;
    }
    await this.postPanel(this.app.lobby(lobby.id), channel);
  }

  private async channel(id: string): Promise<GuildTextBasedChannel | null> {
    const channel = await this.guild.channels.fetch(id).catch(() => null);
    return channel?.isTextBased() ? channel : null;
  }

  private async postPanel(lobby: Lobby, channel: GuildTextBasedChannel) {
    const message = await channel.send(this.panel(lobby));
    this.app.store.setLobbyMessage(lobby.id, channel.id, message.id);
  }

  /** Edits at most once every EDIT_EVERY_MS, always ending on the latest state. */
  private queueEdit(lobby: Lobby) {
    const edit = this.edits.get(lobby.id) ?? { latest: lobby, timer: null, last: 0, shown: '' };
    edit.latest = lobby;
    this.edits.set(lobby.id, edit);
    if (edit.timer) return;
    edit.timer = setTimeout(async () => {
      edit.timer = null;
      const final = edit.latest.status === 'finished' || edit.latest.status === 'cancelled';
      if (final) this.edits.delete(lobby.id);
      const where = this.app.store.lobbyMessage(lobby.id);
      const message = this.panel(edit.latest);
      const text = JSON.stringify(message);
      if (!where || text === edit.shown) return;
      edit.last = Date.now();
      const channel = await this.channel(where.channelId);
      if (!channel) return;
      try {
        await channel.messages.edit(where.messageId, message);
        edit.shown = text;
      } catch (error) {
        logged('edit the lobby message')(error);
      }
    }, Math.max(0, edit.last + EDIT_EVERY_MS - Date.now()));
  }

  private async ping(lobby: Lobby, everyone: string[], text: string) {
    await this.say(lobby, everyone, text, PING_MS);
  }

  /** Answers the lobby message and tags people. Null when the lobby isn't posted anywhere. */
  private async say(lobby: Lobby, everyone: string[], text: string, keepMs: number): Promise<Posted | null> {
    const ids = everyone.filter(isDiscordId);
    const where = this.app.store.lobbyMessage(lobby.id);
    const channel = where && (await this.channel(where.channelId));
    if (!channel) return null;
    const message = await channel.send({
      content: `${ids.map((id) => `<@${id}>`).join(' ')} ${text}`.trim(),
      allowedMentions: { users: ids },
      reply: { messageReference: where.messageId, failIfNotExists: false },
    });
    this.later(keepMs, () => void message.delete().catch(() => {}));
    return message;
  }

  private async postResult(match: MatchSummary) {
    const lobby = this.app.store.lobbyMessageForMatch(match.id);
    const channel = await this.channel(lobby?.channelId ?? this.config.channelId ?? '');
    const playing = this.app.activeLobbies().some((active) => active.maps.some((map) => map.matchId === match.id));
    await channel?.send(resultMessage(match, this.siteUrl, playing, this.app.bets(match.id), this.card));
  }

  private async postNews(message: Message, channelId = this.config.channelId ?? this.app.store.lastChannel()): Promise<Posted | null> {
    const channel = channelId ? await this.channel(channelId) : null;
    return channel ? channel.send(message) : null;
  }

  /** If people kept playing after a recap, the new one replaces it. */
  private async postNight(message: Message, matches: MatchSummary[]) {
    type Recap = { night: number; channelId: string; messageId: string };
    const channelId = this.app.store.lobbyMessageForMatch(matches.at(-1)!.id)?.channelId ?? this.config.channelId;
    if (!channelId) return;
    const old = this.app.store.setting<Recap>('recapMessage');
    if (old?.night === matches[0]!.id) await (await this.channel(old.channelId))?.messages.delete(old.messageId).catch(() => {});
    const sent = await this.postNews(message, channelId);
    if (sent) this.app.store.setSetting('recapMessage', { night: matches[0]!.id, channelId, messageId: sent.id } satisfies Recap);
  }

  // ---- Interactions -------------------------------------------------------

  private async handle(interaction: Interaction) {
    if (interaction.guildId !== this.guild.id || !interaction.isRepliable()) return;
    try {
      const member = await this.member(interaction.user.id);
      if (!member) return;
      this.app.seen(member);
      if (interaction.isChatInputCommand()) await this.command(interaction, member);
      else if (interaction.isMessageComponent() || interaction.isModalSubmit()) await this.component(interaction, member);
    } catch (error) {
      const expected = error instanceof LobbyError || error instanceof StatsError;
      if (!expected) console.error('Interaction failed:', error);
      const content = expected ? error.message : 'Something went wrong. Try again.';
      const reply = interaction.deferred || interaction.replied
        ? interaction.followUp({ content, flags: MessageFlags.Ephemeral })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral });
      await reply.catch(() => {});
    }
  }

  private async command(interaction: ChatInputCommandInteraction, member: Member) {
    switch (interaction.commandName) {
      case 'tenmans': {
        const channel = interaction.channel;
        if (!channel?.isTextBased() || channel.isDMBased()) return;
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mode = interaction.options.getString('teams') as Mode | null;
        const bestOf = interaction.options.getInteger('length') as BestOf | null;
        const settings: Partial<LobbySettings> = { ...(mode ? { mode } : {}), ...(bestOf ? { bestOf } : {}) };
        const existing = this.app.lobbyOf(member.id);
        await this.openHere(channel, () => existing ?? this.app.create(member.id, settings));
        if (!existing) await this.announce(this.app.lobbyOf(member.id)?.id ?? '');
        const done = existing ? "You already had a lobby open, so I've moved it here." : 'Your lobby is open.';
        await interaction.editReply(this.needsRiotId(member.id) ? riotIdPrompt(done) : done);
        return;
      }
      case 'link': {
        await this.link(interaction, member, interaction.options.getString('riot-id', true));
        return;
      }
      case 'rank': {
        const id = interaction.options.getUser('player')?.id ?? member.id;
        const profile = this.app.profile(id);
        if (!profile) throw new LobbyError("They haven't used Tenmans yet.");
        await interaction.reply(rankMessage(profile.player, profile.rank, this.siteUrl));
        return;
      }
      case 'ladder': {
        const act = interaction.options.getString('period') === 'all' ? undefined : this.app.content.acts()[0];
        const ladder = this.app.store.ladder('valorant', act?.start ?? 0, act?.end ?? Number.MAX_SAFE_INTEGER);
        await interaction.reply(ladderMessage(act ? `Ladder: ${act.name}` : 'Ladder: all time', ladder, act !== undefined, this.card, this.siteUrl));
        return;
      }
      case 'versus': {
        const [first, second] = [interaction.options.getUser('other')?.id ?? member.id, interaction.options.getUser('player', true).id];
        const versus = this.app.versus(first, second);
        if (!versus) throw new LobbyError(first === second ? 'Pick two different players.' : "One of them hasn't used Tenmans yet.");
        await interaction.reply(versusMessage(versus, this.siteUrl));
        return;
      }
      case 'predictions': {
        const message = predictorsMessage(this.app.predictors(), this.app.points(member.id), this.card, this.siteUrl);
        await interaction.reply({ ...message, flags: MessageFlags.Ephemeral });
        return;
      }
    }
  }

  private async link(interaction: ChatInputCommandInteraction | ModalSubmitInteraction, member: Member, riotId: string) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await this.app.linkRiot(member.id, riotId);
    } catch (error) {
      if (!(error instanceof StatsError)) throw error;
      await interaction.editReply(riotIdProblem(error.message));
      return;
    }
    const card = this.card(member.id)!;
    await interaction.editReply(`Linked ${card.riot!.handle} (${card.riot!.tierName}). You're at ${card.elo} Elo.`);
  }

  private async component(interaction: MessageComponentInteraction | ModalSubmitInteraction, member: Member) {
    const id = parseCustomId(interaction.customId);
    if (!id) return;
    const { lobbyId, action, arg } = id;
    const act = (a: Parameters<App['act']>[2]) => this.app.act(lobbyId, member, a);

    if (interaction.isModalSubmit()) {
      if (action === 'riot') {
        await this.link(interaction, member, interaction.fields.getTextInputValue('riot-id'));
        return;
      }
      const rounds = (team: string) => Number(interaction.fields.getTextInputValue(team).trim() || NaN);
      act({ type: 'report', score: [rounds('a'), rounds('b')], matchId: Number(arg) });
      await interaction.deferUpdate();
      return;
    }

    switch (action) {
      case 'riot':
        await interaction.showModal({
          customId: interaction.customId,
          title: 'Link your Riot ID',
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.TextInput,
                  customId: 'riot-id',
                  label: 'Riot ID, with the # and tag',
                  placeholder: 'Name#TAG',
                  style: TextInputStyle.Short,
                  maxLength: 30,
                  required: true,
                },
              ],
            },
          ],
        });
        return;
      case 'join':
      case 'leave':
      case 'start':
      case 'cancel':
      case 'lock':
      case 'confirm':
      case 'reject':
        act({ type: action });
        break;
      case 'mode':
        act({ type: 'settings', settings: { mode: this.app.lobby(lobbyId).settings.mode === 'captains' ? 'balanced' : 'captains' } });
        break;
      case 'format':
        act({ type: 'settings', settings: { bestOf: nextFormat(this.app.lobby(lobbyId).settings.bestOf) } });
        break;
      case 'fill':
        if (this.app.fillFromVoice(lobbyId, member) === 0) throw new LobbyError('Nobody to add. Anyone new has to press Join themselves the first time.');
        break;
      case 'call': {
        const { lobby, ids, missing } = this.app.callPlayers(lobbyId, member);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await this.callPlayers(lobby, ids, missing);
        const tagged = ids.filter(isDiscordId).length;
        await interaction.editReply(tagged > 0 ? `Asked, and tagged ${tagged} ${tagged === 1 ? 'person' : 'people'}.` : 'Asked. Nobody has tags turned on yet, so nobody got a notification.');
        return;
      }
      case 'pings': {
        const on = !this.card(member.id)?.pings;
        this.app.setPings(member.id, on);
        const content = on ? "You'll get tagged when a lobby opens or needs players. Press it again to stop." : "You won't get tagged for lobbies any more.";
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        return;
      }
      case 'bet':
      case 'stake': {
        const lobby = this.app.lobby(lobbyId);
        const [side, game, amount] = arg.split(':');
        const [team, matchId] = [Number(side) as TeamIndex, Number(game)];
        const before = this.app.bets(matchId).find((bet) => bet.playerId === member.id);
        const free = this.app.points(member.id).free + (before?.stake ?? 0);
        if (action === 'bet') {
          // Says so now if they can't, instead of after they've chosen an amount.
          this.app.canBet(matchId, member.id);
          await interaction.reply({ ...stakeMenu(lobby, team, matchId, free, before, this.card), flags: MessageFlags.Ephemeral });
        } else {
          const bet = this.app.bet(matchId, member.id, team, amount === 'all' ? free : Number(amount));
          await interaction.update(betPlaced(lobby, bet, this.card));
        }
        return;
      }
      case 'host':
      case 'swap':
      case 'swapout':
      case 'swapin':
      case 'hostreset':
      case 'hostcancel':
        await this.hostTools(interaction, member, lobbyId, action, arg);
        return;
      case 'vote':
        act({ type: 'vote', option: Number(arg) });
        break;
      case 'pick':
        if (interaction.isStringSelectMenu()) act({ type: 'pick', playerId: interaction.values[0]! });
        break;
      case 'ban':
        act({ type: 'ban', map: arg });
        break;
      case 'pickmap':
        act({ type: 'pickMap', map: arg });
        break;
      case 'side':
        act({ type: 'side', side: arg as Side });
        break;
      case 'split':
      case 'merge': {
        const lobby = this.app.lobby(lobbyId);
        if (!member.admin && !lobby.members.includes(member.id)) throw new LobbyError("You're not in this lobby.");
        await interaction.deferUpdate();
        await (action === 'split' ? this.splitVoice(lobby) : this.mergeVoice(lobbyId));
        return;
      }
      case 'check': {
        const { matchId } = this.app.lobby(lobbyId);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const found = matchId !== null && (await this.app.checkNow(matchId));
        await interaction.editReply(found ? 'Found it.' : "It isn't in anyone's match history yet. Try again in a minute, or report the score.");
        return;
      }
      case 'again': {
        const channel = interaction.channel;
        if (!channel?.isTextBased() || channel.isDMBased()) return;
        // Here the id is the match, not a lobby.
        await this.openHere(channel, () => this.app.playAgain(Number(lobbyId), member));
        break;
      }
      case 'report': {
        const lobby = this.app.lobby(lobbyId);
        if (teamOf(lobby, member.id) === null && !member.admin) throw new LobbyError('Only players in this game can report the score.');
        const field = (key: string, team: TeamIndex) => ({
          type: ComponentType.ActionRow as const,
          components: [
            {
              type: ComponentType.TextInput as const,
              customId: key,
              label: `Rounds won by Team ${this.card(lobby.captains?.[team] ?? '')?.name ?? team + 1}`.slice(0, 45),
              style: TextInputStyle.Short,
              maxLength: 2,
              required: true,
            },
          ],
        });
        await interaction.showModal({ customId: customId(lobbyId, 'score', String(lobby.matchId)), title: 'Report the score', components: [field('a', 0), field('b', 1)] });
        return;
      }
    }
    if ((action === 'join' || action === 'again') && this.needsRiotId(member.id)) {
      await interaction.reply({ ...riotIdPrompt("You're in."), flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
  }

  /** Everything here happens in a message only the host sees, so nobody else's screen changes. */
  private async hostTools(interaction: MessageComponentInteraction, member: Member, lobbyId: string, action: string, arg: string) {
    const lobby = this.app.lobby(lobbyId);
    if (member.id !== lobby.hostId && !member.admin) throw new LobbyError('Only the host can do that.');
    const chosen = interaction.isStringSelectMenu() ? interaction.values[0]! : '';
    switch (action) {
      case 'host':
        await interaction.reply({ ...hostMenu(lobby), flags: MessageFlags.Ephemeral });
        return;
      case 'swap':
        await interaction.update(whoLeaves(lobby, this.card));
        return;
      case 'swapout': {
        const busy = new Set(this.app.activeLobbies().filter((other) => other.id !== lobbyId).flatMap((other) => other.members));
        await interaction.update(whoComesIn(lobby, this.card(chosen)!, standIns(lobby, this.app.players(), busy)));
        return;
      }
      case 'swapin':
        this.app.act(lobbyId, member, { type: 'swap', out: arg, in: chosen });
        await interaction.update({ content: `Done. ${this.card(chosen)?.name} takes ${this.card(arg)?.name}'s place.`, components: [] });
        return;
      case 'hostreset':
        this.app.act(lobbyId, member, { type: 'reset' });
        await interaction.update({ content: "Done. Everyone's back in the lobby.", components: [] });
        return;
      case 'hostcancel':
        this.app.act(lobbyId, member, { type: 'cancel' });
        await interaction.update({ content: 'Done. The lobby is cancelled.', components: [] });
        return;
    }
  }

  // ---- Voice --------------------------------------------------------------

  private splits(): Record<string, VoiceSplit> {
    return this.app.store.setting<Record<string, VoiceSplit>>('voiceSplits') ?? {};
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.voiceWork.then(work);
    this.voiceWork = result.catch(() => {});
    return result;
  }

  splitVoice(lobby: Lobby): Promise<number> {
    return this.inTurn(() => this.split(lobby));
  }

  mergeVoice(lobbyId: string): Promise<number> {
    return this.inTurn(() => this.merge(lobbyId));
  }

  private async split(lobby: Lobby): Promise<number> {
    const voiceOf = (id: string) => this.guild.voiceStates.cache.get(id);
    const connected = lobby.teams.flat().filter((id) => voiceOf(id)?.channelId);
    if (connected.length === 0) return 0;

    let split = this.splits()[lobby.id];
    if (!split || split.channels.some((id) => !this.guild.channels.cache.has(id))) {
      // Home is wherever most of the lobby is sitting now.
      const counts = new Map<string, number>();
      for (const id of connected) {
        const channel = voiceOf(id)!.channelId!;
        counts.set(channel, (counts.get(channel) ?? 0) + 1);
      }
      const home = [...counts].sort((a, b) => b[1] - a[1])[0]![0];
      const parent = this.guild.channels.cache.get(home)?.parentId ?? null;
      const create = (team: TeamIndex) =>
        this.guild.channels.create({
          name: `Team ${this.card(lobby.captains?.[team] ?? '')?.name ?? team + 1}`,
          type: ChannelType.GuildVoice,
          parent,
          reason: 'Tenmans game',
        });
      const [a, b] = await Promise.all([create(0), create(1)]);
      split = { home, channels: [a.id, b.id] };
      this.app.store.setSetting('voiceSplits', { ...this.splits(), [lobby.id]: split });
    }

    const moves = lobby.teams.flatMap((team, t) =>
      team.filter((id) => connected.includes(id)).map((id) => voiceOf(id)!.setChannel(split.channels[t]!, 'Tenmans teams')),
    );
    return countDone(await Promise.allSettled(moves));
  }

  /** Only when the teams are in their own channels already. */
  private async moveIn(lobbyId: string, id: string, team: TeamIndex) {
    const split = this.splits()[lobbyId];
    const state = this.guild.voiceStates.cache.get(id);
    if (split && state?.channelId) await state.setChannel(split.channels[team], 'Tenmans teams').catch(logged('move someone in'));
  }

  private async merge(lobbyId: string): Promise<number> {
    const { [lobbyId]: split, ...rest } = this.splits();
    if (!split) return 0;
    let moved = 0;
    let stranded = false;
    for (const id of split.channels) {
      const channel = this.guild.channels.cache.get(id);
      if (!channel?.isVoiceBased()) continue;
      const results = await Promise.allSettled([...channel.members.values()].map((m) => m.voice.setChannel(split.home, 'Tenmans game over')));
      moved += countDone(results);
      // Never delete a channel with people still in it.
      if (results.some((result) => result.status === 'rejected')) stranded = true;
      else await channel.delete('Tenmans game over').catch(logged('remove a team channel'));
    }
    if (!stranded) this.app.store.setSetting('voiceSplits', rest);
    return moved;
  }
}

function countDone(results: PromiseSettledResult<unknown>[]): number {
  for (const result of results) if (result.status === 'rejected') console.warn('Could not move someone:', result.reason?.message);
  return results.filter((result) => result.status === 'fulfilled').length;
}

function logged(what: string) {
  return (error: unknown) => console.warn(`Could not ${what}:`, (error as Error).message);
}
