import { useEffect, useState } from 'react';
import type { MatchSummary, TeamIndex } from '../../shared/types.ts';
import { useStore } from './store.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body), headers: { 'Content-Type': 'application/json' } }),
    });
  } catch {
    throw new ApiError(0, "Can't reach the server. Check your connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data?.error ?? 'Something went wrong. Try again.');
  return data as T;
}

/** Runs an action and shows its error as a toast. Returns null if it failed. */
export async function attempt<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    useStore.getState().say((error as Error).message);
    return null;
  }
}

/** Loads something from the API, and again whenever a dependency or finished match changes it. */
export function useApi<T>(path: string | null, ...deps: unknown[]): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null }>({ path: null, data: null, error: null });
  useEffect(() => {
    if (path === null) return;
    let current = true;
    api<T>(path).then(
      (data) => current && setState({ path, data, error: null }),
      (error: Error) => current && setState({ path, data: null, error: error.message }),
    );
    return () => {
      current = false;
    };
  }, [path, ...deps]);
  // Never show the last page's data while the next one loads.
  return state.path === path ? state : { data: null, error: null };
}

export function useTitle(title: string) {
  useEffect(() => {
    document.title = title ? `${title} · Tenmans` : 'Tenmans';
  }, [title]);
}

/** Server time, refreshed a few times a second while something counts down. */
export function useNow(active: boolean, every = 200): number {
  const offset = useStore((s) => s.clockOffset);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), every);
    setNow(Date.now());
    return () => clearInterval(timer);
  }, [active, every]);
  return now + offset;
}

export const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
export const percent = (part: number, whole: number) => (whole === 0 ? '–' : `${Math.round((part / whole) * 100)}%`);
export const whole = (n: number) => n.toLocaleString();
export const fixed = (n: number | null, digits = 0) => (n === null ? '–' : n.toFixed(digits));

export const winnerOf = (match: MatchSummary): TeamIndex | null =>
  match.score === null ? null : match.score[0] > match.score[1] ? 0 : match.score[0] < match.score[1] ? 1 : null;

const day = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
export const formatTime = (at: number) => time.format(at);

/** Games after midnight still belong to the evening before. */
export function nightOf(at: number): string {
  const night = new Date(at - 6 * 60 * 60 * 1000);
  const days = Math.round((startOfDay(Date.now() - 6 * 60 * 60 * 1000) - startOfDay(night.getTime())) / 86_400_000);
  if (days === 0) return 'Tonight';
  if (days === 1) return 'Last night';
  return day.format(night);
}

function startOfDay(at: number) {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}
