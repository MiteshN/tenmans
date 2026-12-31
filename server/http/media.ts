// Map, agent and rank art. Fetched once from valorant-api.com, shrunk to WebP and kept
// on disk, so pages load fast and visitors never talk to a third party.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import type { GameContent } from '../stats/content.ts';

const SOURCE = 'https://media.valorant-api.com';

const KINDS = {
  'maps/splash': { file: 'splash.png', width: 1920 },
  'maps/list': { file: 'listviewicon.png', width: 456 },
  'agents/portrait': { file: 'fullportrait.png', width: 900 },
  'agents/icon': { file: 'displayicon.png', width: 128 },
  'ranks/icon': { file: 'largeicon.png', width: 128 },
} as const;

export class Media {
  private dir: string;
  private content: GameContent;
  private pending = new Map<string, Promise<Buffer | null>>();

  constructor(dir: string, content: GameContent) {
    this.dir = dir;
    this.content = content;
  }

  /** Null when there's no such picture. Only ids from the game's own lists are accepted. */
  async get(group: string, id: string, kind: string): Promise<Buffer | null> {
    const spec = KINDS[`${group}/${kind}` as keyof typeof KINDS];
    if (!spec) return null;
    let source: string;
    if (group === 'maps' && this.content.maps.some((map) => map.id === id)) source = `maps/${id}`;
    else if (group === 'agents' && this.content.agents.some((agent) => agent.id === id)) source = `agents/${id}`;
    else if (group === 'ranks' && this.content.rankSet && /^\d{1,2}$/.test(id) && Number(id) <= 27) {
      source = `competitivetiers/${this.content.rankSet}/${Number(id)}`;
    } else return null;

    const key = `${group}-${id}-${kind}`;
    let work = this.pending.get(key);
    if (!work) {
      work = this.load(key, `${SOURCE}/${source}/${spec.file}`, spec.width).finally(() => this.pending.delete(key));
      this.pending.set(key, work);
    }
    return work;
  }

  private async load(key: string, url: string, width: number): Promise<Buffer | null> {
    const path = join(this.dir, `${key}.webp`);
    const cached = await readFile(path).catch(() => null);
    if (cached) return cached;
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return null;
    const image = await sharp(Buffer.from(await response.arrayBuffer()))
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    await mkdir(this.dir, { recursive: true });
    await writeFile(`${path}.tmp`, image);
    await rename(`${path}.tmp`, path);
    return image;
  }
}
