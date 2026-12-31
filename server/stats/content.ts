// Agents, maps, acts and the map pool. All of it follows the game by itself:
// new agents and acts come from valorant-api.com, the pool from the live competitive queue.

import type { Act, AgentInfo, Bootstrap, MapInfo, Role } from '../../shared/types.ts';
import type { Store } from '../db.ts';
import type { StatsProvider } from './provider.ts';

const API = 'https://valorant-api.com/v1';
const REFRESH_MS = 6 * 60 * 60 * 1000;
/** Used only until the first successful update. Patch 13.11, December 2026. */
const FALLBACK_POOL = ['Abyss', 'Bind', 'Corrode', 'Haven', 'Lotus', 'Summit', 'Sunset'];
/** Valorant's launch act. Older entries are test seasons. */
const FIRST_ACT = Date.parse('2020-06-01');

type Content = { agents: AgentInfo[]; maps: MapInfo[]; acts: Act[]; rankSet: string | null };
type Season = { uuid: string; displayName: string; title: string | null; type: string | null; startTime: string; endTime: string };

/** "V26 // ACT VI" becomes "V26 Act VI". */
export function actName(season: Pick<Season, 'title' | 'displayName'>): string {
  const [episode, act] = (season.title ?? season.displayName).split('//').map((part) => part.trim());
  if (!act) return episode!;
  return `${episode!.replace(/^EPISODE/i, 'Episode')} ${act.replace(/^ACT/i, 'Act')}`;
}

export function parseActs(seasons: Season[]): Act[] {
  return seasons
    .filter((season) => season.type?.endsWith('::Act') && Date.parse(season.startTime) >= FIRST_ACT)
    .map((season) => ({ id: season.uuid, name: actName(season), start: Date.parse(season.startTime), end: Date.parse(season.endTime) }))
    .sort((a, b) => b.start - a.start);
}

export class GameContent {
  private store: Store;
  private stats: StatsProvider;
  private content: Content;
  private livePool: string[] | null;
  private timer: NodeJS.Timeout | null = null;

  constructor(store: Store, stats: StatsProvider) {
    this.store = store;
    this.stats = stats;
    this.content = store.setting<Content>('content') ?? { agents: [], maps: [], acts: [], rankSet: null };
    this.livePool = store.setting<string[]>('livePool');
  }

  get agents() {
    return this.content.agents;
  }
  get maps() {
    return this.content.maps;
  }
  get rankSet() {
    return this.content.rankSet;
  }

  /** Acts that have started, newest first. */
  acts(now = Date.now()): Act[] {
    return this.content.acts.filter((act) => act.start <= now);
  }

  pool(): { maps: string[]; source: Bootstrap['mapPoolSource'] } {
    const manual = this.store.setting<string[]>('manualPool');
    if (manual) return { maps: manual, source: 'manual' };
    if (this.livePool) return { maps: this.livePool, source: 'live' };
    return { maps: FALLBACK_POOL, source: 'fallback' };
  }

  /** Pass null to follow the live pool again. */
  setManualPool(maps: string[] | null) {
    this.store.setSetting('manualPool', maps);
  }

  async start(onChange: () => void) {
    const refresh = async () => {
      if (await this.refresh()) onChange();
    };
    this.timer = setInterval(refresh, REFRESH_MS);
    await refresh();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Keeps the last good copy of anything that fails to load. True if something changed. */
  async refresh(): Promise<boolean> {
    const before = JSON.stringify([this.content, this.livePool]);
    await Promise.all([
      this.refreshContent().catch((error) => console.warn('Could not update agents, maps and acts:', error.message)),
      this.refreshPool().catch((error) => console.warn('Could not update the map pool:', error.message)),
    ]);
    return JSON.stringify([this.content, this.livePool]) !== before;
  }

  private async refreshPool() {
    const pool = await this.stats.mapPool();
    if (!pool) return;
    this.livePool = [...pool].sort();
    this.store.setSetting('livePool', this.livePool);
  }

  private async refreshContent() {
    const load = async (path: string) => {
      const response = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`valorant-api.com answered ${response.status} for ${path}`);
      return ((await response.json()) as { data: any[] }).data;
    };
    const [agents, maps, seasons, ranks] = await Promise.all([
      load('agents?isPlayableCharacter=true'),
      load('maps'),
      load('seasons'),
      load('competitivetiers'),
    ]);
    this.content = {
      agents: agents
        .map((agent) => ({ id: agent.uuid, name: agent.displayName, role: agent.role.displayName as Role }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      // Only the 5v5 maps have sites; deathmatch arenas and the range don't.
      maps: maps
        .filter((map) => map.tacticalDescription)
        .map((map) => ({ id: map.uuid, name: map.displayName, sites: map.tacticalDescription.replace(' Sites', '') }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      acts: parseActs(seasons),
      rankSet: ranks.at(-1)?.uuid ?? null,
    };
    this.store.setSetting('content', this.content);
  }
}
