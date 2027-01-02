// Tenmans with made-up friends: no Discord app and no API key needed. Run it with "npm run demo".
// With HENRIK_API_KEY in .env, Riot IDs people type in are looked up for real.

import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { Lobby } from '../shared/types.ts';
import { App } from './app.ts';
import type { Community, Member } from './community.ts';
import { Backups } from './backup.ts';
import { fairTeams } from './core/balance.ts';
import { STAKES } from './core/bets.ts';
import { createLobby, currentMap, finishMap, LOBBY_SIZE } from './core/lobby.ts';
import { Store } from './db.ts';
import { Auth } from './http/auth.ts';
import { Media } from './http/media.ts';
import { createServer } from './http/server.ts';
import { addFriends, FRIENDS, pick, playGame, PretendStats, random, runFriends, shuffled } from './pretend.ts';
import { GameContent } from './stats/content.ts';

/** Lets other devices on the same network open it. Uses its own port, so both can run. */
const LAN = process.argv.includes('--lan');
const PORT = Number(process.env.PORT ?? (LAN ? 4711 : 4710));
const DAY = 24 * 60 * 60 * 1000;
/** How long a pretend game lasts before its result shows up. */
const GAME_MS = Number(process.env.DEMO_GAME_SECONDS ?? 40) * 1000;

const YOU = 'kai';
const NEW_PLAYER = { id: 'newbie', name: 'Robin' };

/** Only the stats key: the rest of .env is for the real server. */
function henrikKey(): string | null {
  const file = resolve(import.meta.dirname, '../.env');
  const saved = existsSync(file) ? parseEnv(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).HENRIK_API_KEY : undefined;
  return (process.env.HENRIK_API_KEY ?? saved)?.trim() || null;
}

const community: Community = {
  name: 'The Usual Ten',
  async member(id): Promise<Member | null> {
    const person = id === NEW_PLAYER.id ? NEW_PLAYER : FRIENDS.find((f) => f.id === id);
    return person ? { id, name: person.name, avatar: null, admin: id === YOU } : null;
  },
  splitVoice: async (lobby) => lobby.teams.flat().length,
  mergeVoice: async () => LOBBY_SIZE,
  callPlayers: async () => {},
};

function seedHistory(store: Store, content: GameContent) {
  const now = Date.now();
  addFriends(store, content, now - 300 * DAY);
  store.savePlayer(NEW_PLAYER.id, NEW_PLAYER.name, null, now);

  const agentId = (name: string) => content.agents.find((agent) => agent.name === name)?.id ?? null;
  // Game nights, two or three games each, over the last seven months.
  for (let day = 212; day > 0; day -= 5 + Math.floor(random() * 5)) {
    const present = shuffled(FRIENDS).slice(0, 10);
    const series = random() < 0.3;
    for (let game = 0; game < (series ? 1 : 2 + Math.floor(random() * 2)); game++) {
      const at = now - day * DAY + game * 55 * 60_000;
      const option = pick(fairTeams(present.map((f) => ({ id: f.id, elo: store.rating(f.id, 'valorant').elo, roles: f.roles }))));
      const maps = shuffled(content.pool().maps).slice(0, series ? 3 : 1);
      let lobby: Lobby = {
        ...createLobby('seed', 'valorant', present[0]!.id, { bestOf: series ? 3 : 1 }, at),
        status: 'live',
        teams: option.teams,
        captains: [option.teams[0][0]!, option.teams[1][0]!],
        maps: maps.map((map) => ({ map, pickedBy: null, startSide: 'attack', matchId: null, score: null })),
        map: maps[0]!,
      };
      while (lobby.status === 'live') {
        const index = currentMap(lobby);
        const start = at + index * 55 * 60_000;
        const id = store.startMatch(lobby, start);
        // Whoever isn't playing watches and predicts. From the numbers at hand, so the history stays the same.
        const chance = store.match(id)!.winChance;
        FRIENDS.filter((f) => !present.includes(f)).forEach((f, i) => {
          const team = (id * 7 + i * 3 + f.skill) % 5 < (chance > 0.5 ? 3 : 2) ? 0 : 1;
          store.placeBet(id, f.id, team, STAKES[(id + i) % 3]!, team === 0 ? chance : 1 - chance, start);
        });
        const { score, players, fights } = playGame(option.teams, agentId);
        if (random() > 0.06) {
          const stats = new Map(players.map((p) => [p.puuid.slice('puuid-'.length), p]));
          store.attachScoreboard(id, { id: `seed-${id}`, map: lobby.map }, stats);
          store.saveFights(id, fights, new Map(players.map((p) => [p.puuid, p.puuid.slice('puuid-'.length)])));
        }
        store.finishMatch(id, score, start + 42 * 60_000);
        lobby = finishMap({ ...lobby, maps: lobby.maps.map((map, i) => (i === index ? { ...map, matchId: id } : map)) }, score);
      }
    }
  }
}

const dir = process.env.DEMO_DIR ?? mkdtempSync(join(tmpdir(), 'tenmans-demo-'));
const store = new Store(join(dir, 'demo.db'));
const stats = new PretendStats(GAME_MS, henrikKey);
const content = new GameContent(store, stats);
await content.refresh();
if (!store.player(YOU)) seedHistory(store, content);

const app = new App(store, stats, content);
stats.app = app;
const backups = new Backups(store, join(dir, 'backups'));
backups.run();
const auth = new Auth(app, community, { mode: 'demo', defaultUser: YOU });
const server = await createServer({ app, community, auth, media: new Media(join(dir, 'media'), content), backups, demo: true, logger: true });
// Anyone can sign in as anyone here, so only this computer gets in unless you ask for --lan.
await server.listen({ port: PORT, host: LAN ? '0.0.0.0' : '127.0.0.1' });
app.start();
app.setVoice(['rhea', 'dex', 'moss', 'juno', 'wren', YOU]);
runFriends(app, (id) => id === YOU || id === NEW_PLAYER.id, GAME_MS);
console.log(`Demo running at http://localhost:${PORT}`);
console.log(henrikKey() ? 'Riot IDs are looked up for real.' : 'Riot IDs get a made-up rank. Put HENRIK_API_KEY in .env for real ones.');
if (LAN) {
  const addresses = Object.values(networkInterfaces()).flat().filter((net) => net?.family === 'IPv4' && !net.internal);
  for (const net of addresses) {
    console.log(`\nOn the same Wi-Fi: http://${net!.address}:${PORT}`);
    console.log(`To join as a second player: http://${net!.address}:${PORT}/auth/login?as=${NEW_PLAYER.id}`);
  }
}
