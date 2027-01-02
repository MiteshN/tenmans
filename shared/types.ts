// Types shared by the server, the bot and the website.

export type GameId = 'valorant';
export type TeamIndex = 0 | 1;

export type Mode = 'balanced' | 'captains';
export type CaptainMethod = 'top' | 'volunteer' | 'random';
export type MapMethod = 'veto' | 'random';
export type BestOf = 1 | 3 | 5;

export type LobbySettings = {
  mode: Mode;
  captainMethod: CaptainMethod;
  mapMethod: MapMethod;
  /** Maps in the series. The same teams play until one of them has won most of them. */
  bestOf: BestOf;
  /** Seconds a captain has for each pick or ban. */
  turnSeconds: number;
};

export type LobbyStatus =
  | 'open' // people joining
  | 'voting' // balanced mode: choosing between fair splits
  | 'drafting' // captains mode: picking players
  | 'veto' // banning maps, and picking them in a series
  | 'side' // one captain picks attack or defense for a map
  | 'live' // the game is being played
  | 'finished'
  | 'cancelled';

export type TeamOption = {
  teams: [string[], string[]];
  /** Average Elo per team. */
  avg: [number, number];
  /** Chance that team 0 wins, 0..1. */
  winChance: number;
  /** How many of these ten people's prefer and avoid picks this split follows. */
  wishes: { met: number; total: number };
};

export type DraftPick = { playerId: string; team: TeamIndex; auto: boolean };
export type MapBan = { map: string; team: TeamIndex; auto: boolean };
export type Side = 'attack' | 'defense';

/** One map of a lobby. A single game has one, a best of three has three. */
export type SeriesMap = {
  map: string;
  /** Null for the decider and for random maps. */
  pickedBy: TeamIndex | null;
  /** The side team 0 starts on. Null until it's chosen. */
  startSide: Side | null;
  matchId: number | null;
  /** Null until it's been played. */
  score: [number, number] | null;
};

export type Lobby = {
  id: string;
  game: GameId;
  status: LobbyStatus;
  hostId: string;
  createdAt: number;
  /** The last time anything happened in it. Forgotten lobbies close by themselves. */
  touchedAt: number;
  /** Closed because nobody had touched it for hours. */
  quiet?: true;
  settings: LobbySettings;
  /** In join order. The first ten play; the rest are subs. */
  members: string[];
  volunteers: string[];
  options: TeamOption[];
  votes: Record<string, number>;
  teams: [string[], string[]];
  captains: [string, string] | null;
  picks: DraftPick[];
  mapPool: string[];
  bans: MapBan[];
  /** In the order they get played. */
  maps: SeriesMap[];
  /** The map being played, or the one waiting for a side. */
  map: string | null;
  /** The side team 0 starts on. */
  startSide: Side | null;
  /** When the current turn or vote runs out (ms since epoch). */
  deadline: number | null;
  matchId: number | null;
  /** A score waiting for the other team to confirm. */
  report: { score: [number, number]; by: string } | null;
};

export type LobbyAction =
  | { type: 'join' }
  | { type: 'leave' }
  | { type: 'kick'; playerId: string }
  | { type: 'settings'; settings: Partial<LobbySettings> }
  | { type: 'volunteer'; on: boolean }
  | { type: 'start' }
  | { type: 'vote'; option: number }
  | { type: 'lock'; option?: number }
  | { type: 'pick'; playerId: string }
  | { type: 'ban'; map: string }
  | { type: 'pickMap'; map: string }
  | { type: 'side'; side: Side }
  /** `matchId` is the map the score is for, in case the next one has started by now. */
  | { type: 'report'; score: [number, number]; matchId?: number }
  | { type: 'confirm' }
  | { type: 'reject' }
  /** `in` takes the exact place of `out`, once teams are being made. */
  | { type: 'swap'; out: string; in: string }
  | { type: 'reset' }
  | { type: 'cancel' };

export type Role = 'Duelist' | 'Initiator' | 'Controller' | 'Sentinel';

export type RiotAccount = {
  handle: string;
  region: string;
  tier: number;
  tierName: string;
  rr: number;
  peakTier: number;
  peakTierName: string;
  updatedAt: number;
};

export type AgentTally = { agent: string; games: number; wins: number; acs: number | null; kd: number | null };

export type MapTally = { map: string; games: number; wins: number };

/** What someone plays outside 10-mans, from their Valorant history. */
export type PlayedAgents = {
  queue: 'ranked' | 'unrated';
  /** The act these games are from. Null if they've barely played it, and these are just their latest games. */
  act: string | null;
  games: number;
  /** Most played first. */
  agents: AgentTally[];
};

/** What everyone sees about a player in lists, lobbies and drafts. */
export type PlayerCard = {
  id: string;
  name: string;
  avatar: string | null;
  elo: number;
  games: number;
  wins: number;
  losses: number;
  /** Positive for a win streak, negative for a losing streak. */
  streak: number;
  /** Last five results, newest last. */
  form: boolean[];
  /** Average combat score and K/D over their 10-mans, when we have scoreboards. */
  acs: number | null;
  kd: number | null;
  /** Games where they were the best of all ten. */
  mvps: number;
  /** The roles they really play: in Valorant this act, else in 10-mans. Most played first. */
  playedRoles: Role[];
  /** Every role that counts for them: the ones they play, then the ones they added themselves. */
  roles: Role[];
  /** The first of those. */
  position: Role | null;
  /** Their top agents in Valorant, and in 10-mans. */
  played: PlayedAgents | null;
  customAgents: { agent: string; games: number }[];
  /** How they do on each map, in their recent Valorant games and 10-mans together. */
  maps: MapTally[];
  /** One person they'd like on their team, and one they'd rather not have. */
  prefer: string | null;
  avoid: string | null;
  /** The agent shown on their card: chosen by them, or the one they play most this act. */
  agent: string | null;
  /** They picked that agent themselves, instead of it being their most played. */
  agentChosen: boolean;
  riot: RiotAccount | null;
  /** Wants to be tagged in Discord when a lobby opens or needs people. */
  pings: boolean;
  /** In a voice channel right now. */
  inVoice: boolean;
};

export type MatchLine = {
  playerId: string;
  name: string;
  avatar: string | null;
  team: TeamIndex;
  captain: boolean;
  eloBefore: number;
  eloDelta: number;
  agent: string | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  acs: number | null;
  adr: number | null;
  hs: number | null;
  firstKills: number | null;
  /** Rounds they won as the last one standing, by how many were left. Biggest first. Null if nobody looked. */
  clutches: number[] | null;
  /** Rounds in which they killed all five. */
  aces: number | null;
  /** Their linked account wasn't in the game, and this one nobody has linked was in their spot. */
  playedAs: string | null;
};

/** The series a match belongs to. Teams are the same way round in every map. */
export type MatchSeries = {
  id: number;
  bestOf: BestOf;
  startedAt: number;
  /** Maps won per team. Voided maps don't count. */
  wins: [number, number];
  maps: { matchId: number; map: string | null; score: [number, number] | null; status: MatchSummary['status'] }[];
};

export type MatchSummary = {
  id: number;
  game: GameId;
  status: 'live' | 'done' | 'void';
  map: string | null;
  score: [number, number] | null;
  teamNames: [string, string];
  winChance: number;
  startedAt: number;
  endedAt: number | null;
  hasScoreboard: boolean;
  /** The best of all ten. Null without a scoreboard. */
  mvp: string | null;
  /** Null for a single game. */
  series: MatchSeries | null;
  lines: MatchLine[];
};

/** How often one player killed another. */
export type Duel = { killer: string; victim: string; kills: number };
/** One match with everything we know about it. No duels means nobody looked them up. */
export type MatchDetail = MatchSummary & { duels: Duel[] };

export type ProfileMap = { map: string; games: number; wins: number };
export type ProfileMate = { player: Pick<PlayerCard, 'id' | 'name' | 'avatar'>; games: number; wins: number };

export type Profile = {
  player: PlayerCard;
  rank: number | null;
  peakElo: number;
  history: { matchId: number; at: number; elo: number; delta: number; map: string | null; won: boolean }[];
  maps: ProfileMap[];
  /** Agents in 10-mans, and in Valorant itself. */
  agents: AgentTally[];
  played: PlayedAgents | null;
  bestWith: ProfileMate[];
  worstAgainst: ProfileMate[];
  matches: MatchSummary[];
};

export type LadderRow = {
  playerId: string;
  /** Rating right now. */
  elo: number;
  /** Elo won or lost inside the chosen period. */
  gained: number;
  games: number;
  wins: number;
  losses: number;
  acs: number | null;
  adr: number | null;
  hs: number | null;
  kd: number | null;
  mvps: number;
};

/** Something worth remembering from a night or an act. */
export type Award = {
  kind: 'mvp' | 'climber' | 'nemesis' | 'clutch' | 'ace' | 'game' | 'streak' | 'beating';
  title: string;
  /** Null for awards about a whole game. */
  playerId: string | null;
  /** The other person, for awards about two people. */
  rivalId?: string;
  value: string;
  note: string;
  matchId: number | null;
  map: string | null;
};

/** Games with no long break in between, whatever the calendar says. */
export type Night = { matches: MatchSummary[]; awards: Award[] };

/** One person's side of a head to head. Stats are from the games they played against each other. */
export type VersusSide = {
  wins: number;
  acs: number | null;
  kd: number | null;
  adr: number | null;
  mvps: number;
  /** How often they killed the other one. Null if no game they played against each other has it. */
  kills: number | null;
  clutches: number | null;
};
export type Versus = {
  players: [PlayerCard, PlayerCard];
  against: [VersusSide, VersusSide];
  together: { games: number; wins: number };
  /** Games with both of them, newest first. */
  matches: MatchSummary[];
};

/** Made-up points on who wins a game. */
export type Bet = { playerId: string; team: TeamIndex; stake: number; /** What comes back if they're right, stake included. */ pays: number };
/** What people put on a live game, when it closes, and team 0's chance, which sets what it pays. */
export type Predictions = { until: number; chance: number; bets: Bet[] };
export type Predictor = {
  playerId: string;
  points: number;
  /** Points on games that are still being played. */
  riding: number;
  right: number;
  wrong: number;
};

/** A Valorant act, such as "V26 Act VI". */
export type Act = { id: string; name: string; start: number; end: number };

export type AgentInfo = { id: string; name: string; role: Role };
export type MapInfo = { id: string; name: string; sites: string };

export type Bootstrap = {
  me: { id: string; name: string; avatar: string | null; admin: boolean };
  agents: AgentInfo[];
  maps: MapInfo[];
  mapPool: string[];
  /** Whether the pool follows Valorant's competitive queue or was set by an admin. */
  mapPoolSource: 'live' | 'manual' | 'fallback';
  /** Newest first, only acts that have started. The first one is the current act. */
  acts: Act[];
  /** First login: ask for a Riot ID before anything else. */
  needsRiotId: boolean;
  demo: boolean;
  statsEnabled: boolean;
  serverName: string;
  voiceMembers: string[];
};

export type ServerEvent =
  /** `predictions` has an entry for every live match, by match id. */
  | { type: 'lobbies'; lobbies: Lobby[]; predictions: Record<number, Predictions>; now: number }
  | { type: 'players'; players: PlayerCard[] }
  | { type: 'match'; matchId: number }
  | { type: 'voice'; members: string[] }
  | { type: 'content' };
