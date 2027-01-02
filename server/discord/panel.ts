// The lobby message in Discord: what it says and which buttons it has at each stage.
// Pure, so it can be tested without a Discord connection.

import { ButtonStyle, ComponentType, type APIActionRowComponent, type APIComponentInMessageActionRow, type APIEmbed } from 'discord.js';
import type { Act, Award, Bet, BestOf, LadderRow, Lobby, MatchSummary, Night, PlayerCard, Predictor, TeamIndex, Versus } from '../../shared/types.ts';
import { payout, STAKES, START_POINTS } from '../core/bets.ts';
import { average, winChance } from '../core/elo.ts';
import { mapRecord } from '../core/maps.ts';
import { currentMap, LOBBY_SIZE, mapStep, remainingMaps, seriesScore, starters, turnOf, undrafted, winsNeeded } from '../core/lobby.ts';

export type Message = { embeds: APIEmbed[]; components: APIActionRowComponent<APIComponentInMessageActionRow>[] };
type Button = APIComponentInMessageActionRow;

const NEUTRAL = 0xf2efe8;
const TEAM_COLORS = [0x2f4dff, 0xffc400] as const;
const TEAM_MARKS = ['🟦', '🟨'] as const;

const MODE_NAMES = { captains: 'Captains draft', balanced: 'Auto-balanced teams' } as const;

const formatName = (bestOf: BestOf) => (bestOf === 1 ? 'One map' : `Best of ${bestOf}`);
export const nextFormat = (bestOf: BestOf): BestOf => (bestOf === 1 ? 3 : bestOf === 3 ? 5 : 1);

/** Pretend players in test mode don't have a Discord ID. */
export const isDiscordId = (id: string) => /^\d{15,}$/.test(id);
const mentionOf = (id: string, name: string | undefined) => (isDiscordId(id) ? `<@${id}>` : `${name ?? id} *(pretend)*`);
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

export function customId(lobbyId: string, action: string, arg = ''): string {
  return `tm|${lobbyId}|${action}|${arg}`;
}

export function parseCustomId(id: string): { lobbyId: string; action: string; arg: string } | null {
  const [prefix, lobbyId, action, arg = ''] = id.split('|');
  return prefix === 'tm' && lobbyId && action ? { lobbyId, action, arg } : null;
}

function row(...components: Button[]): APIActionRowComponent<Button> {
  return { type: ComponentType.ActionRow, components };
}

function rows(buttons: Button[]): APIActionRowComponent<Button>[] {
  const out = [];
  for (let i = 0; i < buttons.length; i += 5) out.push(row(...buttons.slice(i, i + 5)));
  return out;
}

const linkButton = (label: string): Button => ({ type: ComponentType.Button, style: ButtonStyle.Primary, label, custom_id: customId('me', 'riot') });

/** For someone who hasn't linked yet. Only they see it. */
export function riotIdPrompt(intro: string): Omit<Message, 'embeds'> & { content: string } {
  return {
    content: `${intro}\n\n**What's your Riot ID?** Your rank sets your starting Elo, so teams are fair from your first game, and your scoreboards get saved. You only do this once.`,
    components: [row(linkButton('Link Riot ID'))],
  };
}

export function riotIdProblem(problem: string): Omit<Message, 'embeds'> & { content: string } {
  return { content: problem, components: [row(linkButton('Try again'))] };
}

type FindCard = (id: string) => PlayerCard | undefined;
/** What only the person who pressed the button sees. */
type Whisper = { content: string; components: Message['components'] };

const points = (n: number) => n.toLocaleString('en-US');
const teamName = (lobby: Lobby, team: TeamIndex, card: FindCard) => `Team ${card(lobby.captains?.[team] ?? '')?.name ?? team + 1}`;
/** Long lists would make Discord refuse the whole message. */
const listed = (items: string[], most = 12) => items.slice(0, most).join(', ') + (items.length > most ? ` and ${items.length - most} more` : '');

/** The chance that each team wins, from everyone's Elo right now. */
function odds(lobby: Lobby, card: FindCard): [number, number] {
  const mean = (team: TeamIndex) => average(lobby.teams[team].map((id) => card(id)?.elo ?? 1000));
  const first = winChance(mean(0), mean(1));
  return [first, 1 - first];
}

export type PanelExtras = {
  /** Off when there's no stats key, because then nobody can link. */
  canLink?: boolean;
  bets?: Bet[];
  /** When predictions for the live game close. Null once they have. */
  betsUntil?: number | null;
};

export function lobbyMessage(lobby: Lobby, card: FindCard, siteUrl: string, { canLink = true, bets = [], betsUntil = null }: PanelExtras = {}): Message {
  const button = (label: string, action: string, style: 1 | 2 | 3 | 4 = ButtonStyle.Secondary, arg = '', disabled = false): Button => ({
    type: ComponentType.Button,
    style,
    label,
    custom_id: customId(lobby.id, action, arg),
    disabled,
  });
  const site: Button = { type: ComponentType.Button, style: ButtonStyle.Link, label: 'Open the room', url: `${siteUrl}/lobby/${lobby.id}` };
  const host = button('Host tools', 'host');
  const elo = (id: string) => card(id)?.elo ?? 1000;
  const mention = (id: string) => mentionOf(id, card(id)?.name);
  const entry = (id: string) => `${mention(id)} \`${elo(id)}\``;
  const teamField = (team: TeamIndex) => {
    const ids = lobby.teams[team];
    return {
      name: `${TEAM_MARKS[team]} ${teamName(lobby, team, card)}`,
      value: ids.map((id) => (lobby.captains?.[team] === id ? `**${entry(id)}** (c)` : entry(id))).join('\n') || 'Nobody yet',
      inline: true,
    };
  };
  const { bestOf } = lobby.settings;
  /** The maps of a series, with results so far. */
  const mapList = lobby.maps
    .map(({ map, pickedBy, score }, i) => {
      const winner = score && score[0] !== score[1] ? TEAM_MARKS[score[0] > score[1] ? 0 : 1] : '';
      const note = score ? `${winner} ${score[0]}-${score[1]}` : lobby.status === 'live' && i === currentMap(lobby) ? 'playing now' : pickedBy !== null ? `${TEAM_MARKS[pickedBy]} pick` : '';
      return `\`${i + 1}\` ${map}${note ? ` ${note}` : ''}`;
    })
    .join('\n');
  const mapField = bestOf > 1 && mapList ? [{ name: `Best of ${bestOf}`, value: mapList }] : [];
  const ends = lobby.deadline ? `<t:${Math.ceil(lobby.deadline / 1000)}:R>` : '';
  const turn = turnOf(lobby);
  const captain = turn === null ? '' : mention(lobby.captains![turn]);
  const color = turn === null ? NEUTRAL : TEAM_COLORS[turn];
  const chance = Math.round(winChance(average(lobby.teams[0].map(elo)), average(lobby.teams[1].map(elo))) * 100);

  switch (lobby.status) {
    case 'open': {
      const playing = starters(lobby);
      const subs = lobby.members.slice(LOBBY_SIZE);
      const left = LOBBY_SIZE - playing.length;
      // Whoever closed the private message, or skipped it on the website, can still link from here.
      const unlinked = canLink ? lobby.members.filter((id) => isDiscordId(id) && !card(id)?.riot) : [];
      return {
        embeds: [
          {
            title: left > 0 ? `10-man lobby: ${left} more to go` : '10-man lobby: ready to start',
            color,
            description: playing.map((id, i) => `\`${String(i + 1).padStart(2)}\` ${entry(id)}`).join('\n'),
            fields: [
              ...(subs.length > 0 ? [{ name: 'Subs', value: subs.map(mention).join(' ') }] : []),
              ...(unlinked.length > 0 ? [{ name: 'No Riot ID yet', value: `${unlinked.map(mention).join(' ')}\nLink it before the game so your rank counts.` }] : []),
            ],
            footer: { text: `${MODE_NAMES[lobby.settings.mode]} · ${formatName(bestOf)}` },
          },
        ],
        components: [
          row(button('Join', 'join', ButtonStyle.Success), button('Leave', 'leave'), button('Add players in voice', 'fill'), ...(unlinked.length > 0 ? [linkButton('Link Riot ID')] : [])),
          row(
            button('Start', 'start', ButtonStyle.Primary, '', left > 0),
            button(lobby.settings.mode === 'captains' ? 'Switch to auto-balance' : 'Switch to captains', 'mode'),
            button(`Switch to ${formatName(nextFormat(bestOf)).toLowerCase()}`, 'format'),
            button('Cancel', 'cancel', ButtonStyle.Danger),
            site,
          ),
          row(...(left > 0 ? [button(`Ask for ${left} more`, 'call')] : []), button('Tag me for lobbies', 'pings')),
        ],
      };
    }

    case 'voting':
      return {
        embeds: [
          {
            title: 'Vote for the teams',
            color,
            description: `Voting ends ${ends}.`,
            fields: lobby.options.map((option, i) => {
              const votes = Object.values(lobby.votes).filter((vote) => vote === i).length;
              const [a, b] = option.teams.map((team) => team.map(mention).join(' '));
              return {
                name: `Option ${i + 1}: ${Math.round(option.winChance * 100)}% to ${Math.round((1 - option.winChance) * 100)}% (${votes} ${votes === 1 ? 'vote' : 'votes'})`,
                value: `${TEAM_MARKS[0]} ${a}\n${TEAM_MARKS[1]} ${b}`,
              };
            }),
          },
        ],
        components: [
          row(...lobby.options.map((_, i) => button(`Option ${i + 1}`, 'vote', ButtonStyle.Primary, String(i))), button('Lock it in', 'lock')),
          row(site, host),
        ],
      };

    case 'drafting': {
      const left = undrafted(lobby).sort((a, b) => elo(b) - elo(a));
      return {
        embeds: [
          {
            title: 'Draft',
            color,
            description: `${captain} is picking. Time runs out ${ends}.`,
            fields: [teamField(0), teamField(1), { name: 'Available', value: left.map(entry).join('\n') }],
          },
        ],
        components: [
          row({
            type: ComponentType.StringSelect,
            custom_id: customId(lobby.id, 'pick'),
            placeholder: 'Captains: pick a player',
            options: left.map((id) => {
              const player = card(id);
              const name = (other: string | null | undefined) => (other ? card(other)?.name : undefined);
              const [prefer, avoid] = [name(player?.prefer), name(player?.avoid)];
              const facts = [`${elo(id)} Elo`, player?.riot?.tierName, player?.position, prefer && `prefers ${prefer}`, avoid && `avoids ${avoid}`]
                .filter(Boolean)
                .join(' · ');
              return { label: player?.name ?? id, value: id, description: facts.slice(0, 100) };
            }),
          }),
          row(site, host),
        ],
      };
    }

    case 'veto': {
      const picking = mapStep(lobby) === 'pick';
      const records = remainingMaps(lobby).map((map) => ({ map, teams: lobby.teams.map((team) => mapRecord(team, map, card)) }));
      const known = records.some(({ teams }) => teams.some((record) => record.rate !== null));
      const lines = records.map(({ map, teams }) => `**${map}** ${teams.map(({ rate, games }, i) => `${TEAM_MARKS[i]} ${rate === null ? '–' : `${rate}%`} (${games})`).join(' ')}`).join('\n');
      const out = lobby.bans.map((ban) => `${TEAM_MARKS[ban.team]} ~~${ban.map}~~`).join('\n');
      return {
        embeds: [
          {
            title: picking ? 'Map picks' : 'Map bans',
            color,
            description: `${captain} is ${picking ? 'picking' : 'banning'} a map. Time runs out ${ends}.`,
            fields: [teamField(0), teamField(1), ...mapField, ...(known ? [{ name: 'Wins on each map (games)', value: lines }] : []), ...(out ? [{ name: 'Banned', value: out }] : [])],
          },
        ],
        components: [...rows(remainingMaps(lobby).map((map) => button(map, picking ? 'pickmap' : 'ban', picking ? ButtonStyle.Success : ButtonStyle.Secondary, map))), row(site, host)],
      };
    }

    case 'side':
      return {
        embeds: [{ title: lobby.map!, color, description: `${captain} picks a side. Time runs out ${ends}.`, fields: [teamField(0), teamField(1), ...mapField] }],
        components: [
          row(button('Attack', 'side', ButtonStyle.Primary, 'attack'), button('Defense', 'side', ButtonStyle.Primary, 'defense'), site, host),
        ],
      };

    case 'live': {
      const attackers = lobby.startSide === 'attack' ? 0 : 1;
      const [a, b] = seriesScore(lobby.maps);
      const title = bestOf === 1 ? `Live on ${lobby.map}` : `Map ${currentMap(lobby) + 1} of ${bestOf}: ${lobby.map} (${a}-${b})`;
      const lines = [`${TEAM_MARKS[attackers]} attacks first. Win chance ${chance}% to ${100 - chance}%.`];
      if (lobby.report) {
        const [a, b] = lobby.report.score;
        lines.push(`${mention(lobby.report.by)} reported **${TEAM_MARKS[0]} ${a} : ${b} ${TEAM_MARKS[1]}**. Someone on the other team has to confirm it.`);
      }
      if (betsUntil) lines.push(`Not playing? Predict the winner below. Closes <t:${Math.ceil(betsUntil / 1000)}:R>.`);
      const backers = ([0, 1] as const)
        .filter((team) => bets.some((bet) => bet.team === team))
        .map((team) => `${TEAM_MARKS[team]} ${listed(bets.filter((bet) => bet.team === team).map((bet) => `${mention(bet.playerId)} ${points(bet.stake)}`))}`);
      const betField = backers.length > 0 ? [{ name: 'Predictions', value: backers.join('\n') }] : [];
      const chances = odds(lobby, card);
      const predict = (team: TeamIndex) => button(`${teamName(lobby, team, card)} wins, pays ${(1 / chances[team]).toFixed(1)}×`.slice(0, 80), 'bet', ButtonStyle.Secondary, `${team}:${lobby.matchId}`);
      return {
        embeds: [{ title, color: NEUTRAL, description: lines.join('\n\n'), fields: [teamField(0), teamField(1), ...mapField, ...betField] }],
        components: [
          lobby.report
            ? row(button('Confirm score', 'confirm', ButtonStyle.Success), button("That's wrong", 'reject', ButtonStyle.Danger))
            : row(button('Report score', 'report', ButtonStyle.Primary), button('Find the result', 'check')),
          ...(betsUntil ? [row(predict(0), predict(1))] : []),
          row(button('Split voice', 'split'), button('Everyone back', 'merge'), site, host),
        ],
      };
    }

    case 'finished':
      return { embeds: [{ title: 'Lobby finished', color: NEUTRAL, description: 'The result is below.' }], components: [] };
    case 'cancelled':
      return { embeds: [lobby.quiet ? { title: 'Lobby closed', color: NEUTRAL, description: 'Nothing happened in it for hours. Open a new one with `/tenmans`.' } : { title: 'Lobby cancelled', color: NEUTRAL }], components: [] };
  }
}

// ---- Messages only one person sees ----------------------------------------

export function hostMenu(lobby: Lobby): Whisper {
  const button = (label: string, action: string, style: 1 | 2 | 4 = ButtonStyle.Secondary): Button => ({ type: ComponentType.Button, style, label, custom_id: customId(lobby.id, action) });
  const playing = lobby.status === 'live';
  return {
    content: `**Host tools**\nSwap a player if someone has to go. Back to the lobby keeps everyone in but starts over${playing ? ", and the game being played won't count" : ''}.`,
    components: [row(button('Swap a player', 'swap', ButtonStyle.Primary), button('Back to the lobby', 'hostreset'), button('Cancel the lobby', 'hostcancel', ButtonStyle.Danger))],
  };
}

const playerOption = (player: PlayerCard, note: string) => ({
  label: player.name.slice(0, 100), value: player.id, description: [note, `${player.elo} Elo`, player.riot?.tierName, player.position].filter(Boolean).join(' · ').slice(0, 100),
});

export function whoLeaves(lobby: Lobby, card: FindCard): Whisper {
  const options = starters(lobby).map(card).filter((player) => player !== undefined).map((player) => {
    const team = lobby.teams.findIndex((ids) => ids.includes(player.id));
    return playerOption(player, team < 0 ? '' : teamName(lobby, team as TeamIndex, card));
  });
  return { content: "Who's leaving?", components: [row({ type: ComponentType.StringSelect, custom_id: customId(lobby.id, 'swapout'), placeholder: 'Pick a player', options })] };
}

/** `coming` is everyone who could come in, likeliest first. Discord shows at most 25. */
export function whoComesIn(lobby: Lobby, out: PlayerCard, coming: PlayerCard[]): Whisper {
  if (coming.length === 0) return { content: `There's nobody to take ${out.name}'s place. They have to join voice or use \`/link\` first.`, components: [] };
  const options = coming.slice(0, 25).map((player) => playerOption(player, lobby.members.includes(player.id) ? 'Sub' : player.inVoice ? 'In voice' : ''));
  return {
    content: `Who takes ${out.name}'s place?`,
    components: [row({ type: ComponentType.StringSelect, custom_id: customId(lobby.id, 'swapin', out.id), placeholder: 'Pick a player', options })],
  };
}

/** Choosing how much to put on a team. `free` includes what's already on this game. */
export function stakeMenu(lobby: Lobby, team: TeamIndex, matchId: number, free: number, before: Bet | undefined, card: FindCard): Whisper {
  const chance = odds(lobby, card)[team];
  const button = (label: string, stake: number | 'all', disabled: boolean): Button => ({
    type: ComponentType.Button, style: ButtonStyle.Secondary, label, custom_id: customId(lobby.id, 'stake', `${team}:${matchId}:${stake}`), disabled,
  });
  const current = before ? `You have ${points(before.stake)} on ${teamName(lobby, before.team, card)}. This replaces it.\n` : '';
  return {
    content: `${current}You have **${points(free)} points**. How many on **${teamName(lobby, team, card)}**? 100 would get you ${points(payout(100, chance))} back if they win.`,
    components: [row(...STAKES.map((stake) => button(points(stake), stake, stake > free)), button(`All ${points(free)}`, 'all', free === 0))],
  };
}

export function betPlaced(lobby: Lobby, bet: Bet, card: FindCard): Whisper {
  return { content: `**${points(bet.stake)}** on **${teamName(lobby, bet.team, card)}**. You get ${points(bet.pays)} back if they win. You can change it until predictions close.`, components: [] };
}

// ---- Results and recaps ----------------------------------------------------

/** How the series stands after this map, or nothing for a single game. */
function seriesNews({ series, teamNames }: MatchSummary): string | null {
  if (!series) return null;
  const [a, b] = series.wins;
  const [high, low] = [Math.max(a, b), Math.min(a, b)];
  if (high === low) return `The series is tied ${high}-${low}, best of ${series.bestOf}.`;
  const leader = `Team ${teamNames[a > b ? 0 : 1]}`;
  return high >= winsNeeded(series.bestOf) ? `**${leader} wins the series ${high}-${low}.**` : `${leader} leads ${high}-${low}, best of ${series.bestOf}.`;
}

/** `playing` means more maps of the series are still to come. */
export function resultMessage(match: MatchSummary, siteUrl: string, playing = false, bets: Bet[] = [], card: FindCard = () => undefined): Message {
  const strangers = match.lines
    .filter((line) => line.playedAs)
    .map((line) => `${mentionOf(line.playerId, line.name)}'s linked account wasn't in this game, but **${line.playedAs}** was. If that was someone else, an admin can fix it on the match page.`);
  const news = [seriesNews(match), ...strangers].filter(Boolean).join('\n');
  const [a, b] = match.score!;
  const winner: TeamIndex = a > b ? 0 : 1;
  const field = (team: TeamIndex) => ({
    name: `${TEAM_MARKS[team]} Team ${match.teamNames[team]}`,
    value: match.lines
      .filter((line) => line.team === team)
      .map((line) => {
        const kda = line.kills === null ? '' : ` ${line.kills}/${line.deaths}/${line.assists}`;
        return `${mentionOf(line.playerId, line.name)}${kda} **${signed(line.eloDelta)}**${line.playerId === match.mvp ? ' `MVP`' : ''}`;
      })
      .join('\n'),
    inline: true,
  });
  const best = match.lines.find((line) => line.playerId === match.mvp);
  const callers = (right: boolean) =>
    listed(bets.filter((bet) => (bet.team === winner) === right).map((bet) => `${mentionOf(bet.playerId, card(bet.playerId)?.name)} **${signed(right ? bet.pays - bet.stake : -bet.stake)}**`));
  const called = [callers(true) && `Right: ${callers(true)}`, callers(false) && `Wrong: ${callers(false)}`].filter(Boolean).join('\n');
  return {
    embeds: [
      {
        title: `Team ${match.teamNames[winner]} wins ${Math.max(a, b)}-${Math.min(a, b)}${match.map ? ` on ${match.map}` : ''}`,
        color: TEAM_COLORS[winner],
        ...(news ? { description: news } : {}),
        fields: [field(0), field(1), ...(called ? [{ name: 'Predictions', value: called }] : [])],
        ...(best ? { footer: { text: `MVP: ${best.name}, ${Math.round(best.acs!)} ACS` } } : {}),
      },
    ],
    components: [
      row(
        ...(playing ? [] : [{ type: ComponentType.Button, style: ButtonStyle.Primary, label: 'Play again', custom_id: customId(String(match.id), 'again') } as Button]),
        { type: ComponentType.Button, style: ButtonStyle.Link, label: 'Full scoreboard', url: `${siteUrl}/matches/${match.id}` },
      ),
    ],
  };
}

export function ladderMessage(title: string, rowsIn: LadderRow[], byGain: boolean, card: (id: string) => PlayerCard | undefined, siteUrl: string): Message {
  const value = (r: LadderRow) => (byGain ? r.gained : r.elo);
  const top = [...rowsIn].sort((x, y) => value(y) - value(x)).slice(0, 10);
  const lines = top.map((r, i) => `\`${String(i + 1).padStart(2)}\` ${mentionOf(r.playerId, card(r.playerId)?.name)} **${byGain ? signed(r.gained) : r.elo}** ${r.wins}W ${r.losses}L`);
  return {
    embeds: [{ title, color: NEUTRAL, description: lines.join('\n') || 'No games yet.' }],
    components: [row({ type: ComponentType.Button, style: ButtonStyle.Link, label: 'Full ladder', url: `${siteUrl}/ladder` })],
  };
}

const linkTo = (label: string, url: string): Message['components'] => [row({ type: ComponentType.Button, style: ButtonStyle.Link, label, url })];

const awardFields = (awards: Award[], card: FindCard) =>
  awards.map(({ title, playerId, value, note }) => ({
    name: title, value: `${playerId ? `${mentionOf(playerId, card(playerId)?.name)}\n` : ''}**${value}**\n${note}`, inline: true,
  }));

export function nightMessage({ matches, awards }: Night, card: FindCard, siteUrl: string): Message {
  return {
    embeds: [{ title: `Night recap: ${matches.length} games`, color: NEUTRAL, fields: awardFields(awards, card) }],
    components: linkTo('See the whole night', `${siteUrl}/nights/${matches[0]!.id}`),
  };
}

export function actMessage(act: Act, ladder: LadderRow[], awards: Award[], card: FindCard, siteUrl: string): Message {
  const top = [...ladder].sort((a, b) => b.gained - a.gained).slice(0, 3);
  const podium = top.map((r, i) => `\`${i + 1}\` ${mentionOf(r.playerId, card(r.playerId)?.name)} **${signed(r.gained)}** ${r.wins}W ${r.losses}L`);
  return {
    embeds: [{ title: `${act.name} is over`, color: NEUTRAL, description: podium.join('\n'), fields: awardFields(awards, card), footer: { text: 'The new act starts from zero. Your Elo stays.' } }],
    components: linkTo('Final ladder', `${siteUrl}/ladder?act=${act.id}`),
  };
}

export function predictorsMessage(board: Predictor[], mine: { points: number; free: number }, card: FindCard, siteUrl: string): Message {
  const lines = board.slice(0, 10).map((p, i) => `\`${String(i + 1).padStart(2)}\` ${mentionOf(p.playerId, card(p.playerId)?.name)} **${points(p.points)}** ${p.right} right, ${p.wrong} wrong`);
  return {
    embeds: [
      {
        title: 'Predictions', color: NEUTRAL,
        description: lines.join('\n') || `Nobody has predicted a game yet. Everyone starts with ${points(START_POINTS)} made-up points.`,
        footer: { text: `You have ${points(mine.points)} points` },
      },
    ],
    components: linkTo('All predictions', `${siteUrl}/ladder?board=predictions`),
  };
}

export function versusMessage({ players: [a, b], against, together, matches }: Versus, siteUrl: string): Message {
  const [x, y] = against;
  const played = x.wins + y.wins;
  const stats = (side: Versus['against'][number], other: PlayerCard) =>
    side.acs === null ? 'No scoreboards yet' : `${side.kills === null ? '' : `Killed ${other.name} ${side.kills}×\n`}${Math.round(side.acs)} ACS\n${side.kd!.toFixed(2)} K/D`;
  const lines = [
    played === 0 ? "They haven't played against each other yet." : x.wins === y.wins ? `All square after ${played} games against each other.` : `**${(x.wins > y.wins ? a : b).name}** is ahead after ${played} ${played === 1 ? 'game' : 'games'} against each other.`,
    together.games > 0 ? `On the same team: ${together.wins}W ${together.games - together.wins}L.` : '',
  ];
  return {
    embeds: [
      {
        title: `${a.name} ${x.wins}–${y.wins} ${b.name}`, color: NEUTRAL, description: lines.filter(Boolean).join('\n'),
        ...(played > 0 ? { fields: [{ name: a.name, value: stats(x, b), inline: true }, { name: b.name, value: stats(y, a), inline: true }] } : {}),
      },
    ],
    components: linkTo(matches.length > 0 ? 'See the games' : 'Open on the website', `${siteUrl}/versus/${a.id}/${b.id}`),
  };
}

export function rankMessage(player: PlayerCard, place: number | null, siteUrl: string): Message {
  const facts = [
    place ? `#${place} on the ladder` : 'No 10-mans yet',
    `${player.wins}W ${player.losses}L${player.mvps > 0 ? `, ${player.mvps} ${player.mvps === 1 ? 'MVP' : 'MVPs'}` : ''}`,
    player.riot ? `${player.riot.handle}, ${player.riot.tierName}` : 'No Riot ID linked',
  ];
  return {
    embeds: [
      {
        title: `${player.name}: ${player.elo} Elo`,
        color: NEUTRAL,
        description: facts.join('\n'),
        ...(player.avatar ? { thumbnail: { url: player.avatar } } : {}),
      },
    ],
    components: [row({ type: ComponentType.Button, style: ButtonStyle.Link, label: 'Profile', url: `${siteUrl}/players/${player.id}` })],
  };
}
