/**
 * Display-only operator notes for DSH's sidebar Session list.
 *
 * One small poller is shared by every row component, so a page with many
 * Sessions still makes at most one request per interval. The data never enters
 * a Session title or any WeCom path.
 */
import type { SessionOwnersView } from '../shared/protocol.ts';
import { fetchSessionOwners } from './api.ts';

export const SESSION_OWNER_REFRESH_MS = 5000;

export interface SessionOwnerStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): SessionOwnersView;
  refresh(): Promise<void>;
  start(): () => void;
}

const EMPTY: SessionOwnersView = { owners: {} };

function normalize(view: SessionOwnersView | undefined): SessionOwnersView {
  const owners: Record<string, string> = {};
  if (view && view.owners && typeof view.owners === 'object' && !Array.isArray(view.owners)) {
    for (const [sessionId, label] of Object.entries(view.owners)) {
      if (typeof label === 'string' && label) owners[sessionId] = label;
    }
  }
  return { owners };
}

function same(a: SessionOwnersView, b: SessionOwnersView): boolean {
  const keys = Object.keys(a.owners);
  if (keys.length !== Object.keys(b.owners).length) return false;
  return keys.every(key => a.owners[key] === b.owners[key]);
}

export function createSessionOwnerStore(
  load: () => Promise<SessionOwnersView> = () => fetchSessionOwners(),
  intervalMs = SESSION_OWNER_REFRESH_MS,
): SessionOwnerStore {
  let snapshot: SessionOwnersView = EMPTY;
  const listeners = new Set<() => void>();
  let started = false;
  let inflight = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let onVisibility: (() => void) | undefined;

  async function refresh(): Promise<void> {
    if (inflight) return;
    inflight = true;
    try {
      const next = normalize(await load());
      if (same(snapshot, next)) return;
      snapshot = next;
      for (const listener of listeners) listener();
    } catch {
      // The marker is decoration: keep the last known labels when the host is
      // restarting or the route is briefly unavailable.
    } finally {
      inflight = false;
    }
  }

  function start(): () => void {
    if (started) return () => {};
    started = true;
    const doc = typeof document === 'undefined' ? undefined : document;
    onVisibility = () => {
      if (doc?.visibilityState !== 'hidden') void refresh();
    };
    if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility);
    void refresh();
    timer = setInterval(() => {
      if (doc && doc.visibilityState === 'hidden') return;
      void refresh();
    }, intervalMs);
    return () => {
      started = false;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      if (doc && onVisibility && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibility);
      }
      onVisibility = undefined;
    };
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    refresh,
    start,
  };
}
