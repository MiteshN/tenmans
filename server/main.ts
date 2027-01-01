import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { App } from './app.ts';
import { Backups } from './backup.ts';
import { loadConfig } from './config.ts';
import { backupsOf, Store } from './db.ts';
import { DiscordBot } from './discord/bot.ts';
import { Auth } from './http/auth.ts';
import { Media } from './http/media.ts';
import { createServer } from './http/server.ts';
import { GameContent } from './stats/content.ts';
import { HenrikStats } from './stats/henrik.ts';
import { noStats } from './stats/provider.ts';

/** `npm run start:test`: the real bot and site, with pretend players to fill the lobby and its own data. */
const TEST = process.argv.includes('--test');
const TEST_GAME_MS = 60_000;

async function main() {
  const config = loadConfig();
  if (TEST) config.dataDir = join(config.dataDir, 'test');
  mkdirSync(config.dataDir, { recursive: true });
  const database = join(config.dataDir, 'tenmans.db');
  const store = new Store(database);
  const backups = new Backups(store, backupsOf(database));
  const pretend = TEST ? await import('./pretend.ts') : null;
  const pretendStats = pretend && new pretend.PretendStats(TEST_GAME_MS, () => config.henrikKey);
  const stats = pretendStats ?? (config.henrikKey ? new HenrikStats(config.henrikKey) : noStats);
  if (!stats.enabled) console.warn('HENRIK_API_KEY is not set: no rank lookup, and scores have to be entered by hand.');
  const content = new GameContent(store, stats);
  const app = new App(store, stats, content);
  if (pretend && pretendStats) {
    pretendStats.app = app;
    await content.refresh();
    if (!store.player(pretend.FRIENDS[0]!.id)) pretend.addFriends(store, content, Date.now());
  }

  const bot = new DiscordBot(config.discord, config.publicUrl);
  await bot.start(app);
  const auth = new Auth(app, bot, {
    mode: 'discord',
    clientId: config.discord.clientId,
    clientSecret: config.discord.clientSecret,
    publicUrl: config.publicUrl,
  });
  const media = new Media(join(config.dataDir, 'media'), content);
  const server = await createServer({ app, community: bot, auth, media, backups, demo: false, logger: true });
  await server.listen({ port: config.port, host: '0.0.0.0' });
  app.start();
  backups.start();
  if (pretend) {
    const made = new Set(pretend.FRIENDS.map((friend) => friend.id));
    pretend.runFriends(app, (id) => !made.has(id), TEST_GAME_MS);
  }
  console.log(`Tenmans is running for ${bot.name} at ${config.publicUrl}${TEST ? ' in test mode, with pretend players' : ''}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    app.stop();
    backups.stop();
    await Promise.allSettled([server.close(), bot.stop()]);
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
