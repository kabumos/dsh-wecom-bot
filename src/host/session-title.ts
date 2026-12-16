import type { HostContext } from './dsh.js';

/**
 * Session titles.
 *
 * New Sessions are left untitled so DSH's own title service names them from
 * the conversation — the same first-message summary other Sessions get.
 *
 * Older plugin versions pinned every Session to `wecom-bot-<principal>` via
 * `sessionTitle.rename`. That `user` title stops DSH's automatic generator, so
 * on the next prompt this helper asks DSH to refresh the title, which unpins it
 * and lets the summary replace the synthetic name. All of this is decoration:
 * a missing service or a refused refresh is journaled, never fatal.
 *
 * A title can carry a leading marker emoji (the session-markers plugin adds
 * one, e.g. `📝 wecom-bot-…`). That decoration is not part of the legacy name
 * and must not hide it from the refresh check.
 */

export const SESSION_TITLE_PREFIX = 'wecom-bot-';

/** Drop leading emoji markers (and the spaces after them) before detecting a
 * legacy title. `session-markers` writes `📝 <title>` via the user source. */
function withoutLeadingMarkers(title: string): string {
  let rest = title.trimStart();
  for (;;) {
    const match = /^(?:\p{Extended_Pictographic}|\uFE0F|\u200D|\u20E3)+/u.exec(rest);
    if (!match) return rest;
    rest = rest.slice(match[0].length).trimStart();
  }
}

/** `ctx.sessions`: the in-memory Session store, for the live Session object. */
export interface SessionStore {
  get(id: string): unknown;
}

export interface SessionTitleSnapshot {
  readonly title: string;
  readonly source?: { readonly kind?: string };
}

/** `ctx.sessionTitle`: title folding plus the explicit refresh. */
export interface SessionTitleService {
  get?(session: never): SessionTitleSnapshot | undefined;
  refresh?(session: never, signal?: AbortSignal): Promise<unknown>;
}

export interface SessionTitler {
  /** Replace a legacy pinned title on the next prompt; never throws. */
  refreshLegacy(sessionId: string): Promise<void>;
}

export interface SessionTitlerOptions {
  readonly ctx: Pick<HostContext, 'get'>;
  readonly journal?: { write(record: Record<string, unknown>): void };
}

export function createSessionTitler(options: SessionTitlerOptions): SessionTitler {
  const journal = options.journal ?? { write() {} };
  const refreshing = new Set<string>();
  return {
    async refreshLegacy(sessionId) {
      try {
        const sessions = options.ctx.get?.('sessions') as SessionStore | undefined;
        const titles = options.ctx.get?.('sessionTitle') as SessionTitleService | undefined;
        const session = sessions?.get?.(sessionId);
        if (!session || typeof titles?.get !== 'function' || typeof titles?.refresh !== 'function') return;
        const current = titles.get(session as never);
        if (current?.source?.kind !== 'user'
          || !withoutLeadingMarkers(current.title).startsWith(SESSION_TITLE_PREFIX)) return;
        if (refreshing.has(sessionId)) return;
        refreshing.add(sessionId);
        try {
          await titles.refresh(session as never);
          journal.write({ event: 'dsh.session.title', sessionId, outcome: 'refreshed' });
        } catch (error) {
          journal.write({ event: 'dsh.session.title', level: 'warn', sessionId, outcome: 'refresh-failed', error });
        } finally {
          refreshing.delete(sessionId);
        }
      } catch (error) {
        journal.write({ event: 'dsh.session.title', level: 'warn', sessionId, outcome: 'refresh-failed', error });
      }
    },
  };
}
