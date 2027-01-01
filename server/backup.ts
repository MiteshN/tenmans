// A copy of the database for each day, next to it in "backups". The newest is refreshed every hour.

import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './db.ts';

const KEEP_DAYS = 14;
const DAILY = /^tenmans-\d{4}-\d\d-\d\d\.db$/;

export class Backups {
  private store: Store;
  private dir: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(store: Store, dir: string) {
    this.store = store;
    this.dir = dir;
  }

  start() {
    this.run();
    this.timer = setInterval(() => this.run(), 60 * 60_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  run(now = Date.now()) {
    const name = `tenmans-${new Date(now).toISOString().slice(0, 10)}.db`;
    const unfinished = join(this.dir, 'unfinished.db');
    try {
      // Only a complete copy replaces the last one.
      this.store.copyTo(unfinished);
      renameSync(unfinished, join(this.dir, name));
      for (const old of this.days().slice(KEEP_DAYS)) rmSync(join(this.dir, old));
    } catch (error) {
      console.error('Could not back up the database:', (error as Error).message);
    }
  }

  private days(): string[] {
    return existsSync(this.dir) ? readdirSync(this.dir).filter((file) => DAILY.test(file)).sort().reverse() : [];
  }

  /** When the newest copy was made, and how many days there are. */
  status(): { latest: number | null; days: number } {
    const days = this.days();
    return { latest: days[0] ? statSync(join(this.dir, days[0])).mtimeMs : null, days: days.length };
  }
}
