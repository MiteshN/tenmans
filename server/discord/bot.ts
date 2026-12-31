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
import { currentMap, LobbyError, starters, teamOf } from '../core/lobby.ts';
import { StatsError } from '../stats/provider.ts';
import { customId, isDiscordId, ladderMessage, lobbyMessage, nextFormat, parseCustomId, rankMessage, resultMessage, riotIdProblem, riotIdPrompt } from './panel.ts';

/** Discord allows about one edit a second per channel. */
const EDIT_EVERY_MS = 1_200;

type VoiceSplit = { home: string; channels: [string, string] };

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
    app.on('match', (match, kind) => {
      if (kind === 'finished') void this.postResult(match).catch(logged('post the result'));
    });
    await this.syncVoice();
    // Pick up where we left off after a restart.
    for (const lobby of app.activeLobbies()) this.queueEdit(lobby);
  }

  async stop() {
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
      if (channel) await this.postPanel(lobby, channel);
    }
    this.queueEdit(lobby);

    if (previous?.status === 'open' && (lobby.status === 'drafting' || lobby.status === 'voting')) {
      await this.ping(lobby, starters(lobby), lobby.status === 'drafting' ? 'The draft is starting.' : 'Vote for the teams.');
    }
    if (lobby.status === 'live' && previous?.status === 'live' && lobby.matchId !== previous.matchId && previous.matchId !== null) {
      const attackers = this.card(lobby.captains?.[lobby.startSide === 'attack' ? 0 : 1] ?? '')?.name;
      await this.ping(lobby, lobby.teams.flat(), `Next up is map ${currentMap(lobby) + 1}: **${lobby.map}**. Team ${attackers} attacks first.`);
    }
    if (lobby.status === 'live' && previous?.status !== 'live') await this.splitVoice(lobby);
    if (previous?.status === 'live' && lobby.status !== 'live') await this.mergeVoice(lobby.id);
  }

  private needsRiotId = (id: string) => this.app.stats.enabled && !this.card(id)?.riot;

  private card = (id: string) => this.app.players().find((player) => player.id === id);

  private panel(lobby: Lobby) {
    const cards = new Map(this.app.players().map((player) => [player.id, player]));
    return lobbyMessage(lobby, (id) => cards.get(id), this.siteUrl, this.app.stats.enabled);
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
    const ids = everyone.filter(isDiscordId);
    const where = this.app.store.lobbyMessage(lobby.id);
    const channel = where && (await this.channel(where.channelId));
    if (!channel) return;
    const message = await channel.send({
      content: `${ids.map((id) => `<@${id}>`).join(' ')} ${text}`,
      allowedMentions: { users: ids },
      reply: { messageReference: where.messageId, failIfNotExists: false },
    });
    setTimeout(() => void message.delete().catch(() => {}), 5 * 60_000).unref();
  }

  private async postResult(match: MatchSummary) {
    const lobby = this.app.store.lobbyMessageForMatch(match.id);
    const channel = await this.channel(lobby?.channelId ?? this.config.channelId ?? '');
    const playing = this.app.activeLobbies().some((active) => active.maps.some((map) => map.matchId === match.id));
    await channel?.send(resultMessage(match, this.siteUrl, playing));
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
