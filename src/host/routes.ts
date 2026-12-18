import {
  RECONNECT_ROUTE, SESSION_OWNERS_ROUTE, SHARE_ROUTE, STORE_ROUTE, STATE_ROUTE,
  isNotifyMode, type ReconnectResponse, type ShareReplyRequest, type ShareReplyResponse, type StoreOp, type StoreResponse,
} from '../shared/protocol.js';
import type { FetchRoute } from './dsh.js';
import type { Runtime } from './runtime.js';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const MAX_OPS = 200;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/**
 * `GET /api/wecom-bot/state[?refresh=1]` for the settings page.
 *
 * Registered on DSH's Connection Fetch channel, which authenticates the DSH
 * operator (Host/Origin checks and session cookie) before dispatching, so
 * rejected WeCom IDs, groups and Session titles are never served to anyone
 * else.
 */
export function stateRoute(runtime: Pick<Runtime, 'state'>): FetchRoute {
  return {
    path: STATE_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const refresh = new URL(request.url, 'http://localhost').searchParams.get('refresh') === '1';
      try {
        return json(await runtime.state({ refresh }));
      } catch {
        return json({ error: 'state unavailable' }, 500);
      }
    },
  };
}

/**
 * `GET /api/wecom-bot/session-owners` — operator notes for DSH's Session list.
 *
 * Same authenticated Connection Fetch channel as the settings routes. The
 * mapping is display-only: it never enters a Session title, prompt, journal
 * record or WeCom message.
 */
export function sessionOwnersRoute(runtime: Pick<Runtime, 'sessionOwners'>): FetchRoute {
  return {
    path: SESSION_OWNERS_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      try {
        return json(await runtime.sessionOwners());
      } catch {
        return json({ error: 'session owners unavailable' }, 500);
      }
    },
  };
}

/**
 * `POST /api/wecom-bot/share` — the DSH page's "发送至企业微信" action.
 *
 * Same authenticated Connection Fetch channel as the settings routes: the DSH
 * operator picks one finalized assistant message and the Host re-sends only
 * its visible text to the chats that already receive this Session's notices.
 */
export function shareRoute(runtime: Pick<Runtime, 'shareReply'>): FetchRoute {
  return {
    path: SHARE_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      let body: Partial<ShareReplyRequest> | undefined;
      try {
        body = await request.json() as Partial<ShareReplyRequest>;
      } catch {
        return json({ ok: false, error: '请求体不是 JSON。' } satisfies ShareReplyResponse, 400);
      }
      const sessionId = body && typeof body === 'object' ? body.sessionId : undefined;
      const messageId = body && typeof body === 'object' ? body.messageId : undefined;
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200
        || typeof messageId !== 'string' || !messageId || messageId.length > 200) {
        return json({ ok: false, error: '缺少要发送的会话或回复。' } satisfies ShareReplyResponse, 400);
      }
      const rawRecipient: unknown = body && typeof body === 'object' ? body.recipient : undefined;
      let recipient: ShareReplyRequest['recipient'];
      if (rawRecipient !== undefined) {
        const record = rawRecipient && typeof rawRecipient === 'object' && !Array.isArray(rawRecipient)
          ? rawRecipient as Record<string, unknown> : undefined;
        if (!record || (record.kind !== 'user' && record.kind !== 'group')
          || typeof record.id !== 'string' || !record.id || record.id.length > 200) {
          return json({ ok: false, error: '收件人不正确，请重新选择。' } satisfies ShareReplyResponse, 400);
        }
        recipient = { kind: record.kind, id: record.id };
      }
      try {
        const result = await runtime.shareReply(sessionId, messageId, recipient);
        return json(result, result.ok || result.needsRecipient ? 200 : 422);
      } catch {
        return json({ ok: false, error: '发送失败，请稍后重试。' } satisfies ShareReplyResponse, 500);
      }
    },
  };
}

/**
 * `POST /api/wecom-bot/reconnect` — the settings page's 「重新连接」 button.
 *
 * Same authenticated Connection Fetch channel as the other routes: rebuilds the
 * WeCom connection with a fresh client so a retry-exhausted SDK starts over.
 */
export function reconnectRoute(runtime: Pick<Runtime, 'reconnect'>): FetchRoute {
  return {
    path: RECONNECT_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch() {
      try {
        const result = await runtime.reconnect();
        return json(result, result.ok ? 200 : 422);
      } catch {
        return json({ ok: false, error: '重新连接失败，请稍后重试。' } satisfies ReconnectResponse, 500);
      }
    },
  };
}

/**
 * Whether one parsed body entry is a store op this Host understands.
 *
 * Every {@link StoreOp} variant must be accepted here: the route rejects a whole
 * batch for one unknown op, so a missing case silently disables a page feature (a
 * 备注 edit, say) while the client keeps offering it.
 */
export function isStoreOp(value: unknown): value is StoreOp {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  switch (record.op) {
    case 'group.add':
      return record.name === undefined || typeof record.name === 'string';
    case 'group.update':
      return typeof record.id === 'string' && Boolean(record.patch) && typeof record.patch === 'object';
    case 'group.delete':
      return typeof record.id === 'string';
    case 'member.add':
      return typeof record.groupId === 'string' && (record.kind === 'user' || record.kind === 'group');
    case 'member.update':
      return typeof record.key === 'string' && Boolean(record.patch) && typeof record.patch === 'object';
    case 'member.model':
      return typeof record.key === 'string' && typeof record.sessionId === 'string'
        && Boolean(record.selection) && typeof record.selection === 'object' && !Array.isArray(record.selection);
    case 'member.permission':
      return typeof record.key === 'string' && typeof record.sessionId === 'string' && typeof record.permission === 'string';
    case 'member.remove':
    case 'member.archive':
      return typeof record.key === 'string';
    case 'label.set':
      return typeof record.key === 'string' && typeof record.label === 'string';
    case 'notify.set':
      return typeof record.userId === 'string' && isNotifyMode(record.mode);
    // The field-by-field validation belongs to `validateSettingsPatch`: this
    // guard only answers "is this an op this Host knows at all".
    case 'settings.set':
      return Boolean(record.patch) && typeof record.patch === 'object' && !Array.isArray(record.patch);
    default:
      return false;
  }
}

/**
 * `POST /api/wecom-bot/store` — apply settings-page edits to the plugin's own
 * document: the settings block, the groups, the members and the notes. Same
 * authenticated channel as the state route; the response carries the fresh table
 * so the page never has to guess what was applied.
 */
export function storeRoute(runtime: Pick<Runtime, 'routingView' | 'applyOps'>): FetchRoute {
  return {
    path: STORE_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: '请求体不是 JSON。' } satisfies StoreResponse, 400);
      }
      const ops = (body as { ops?: unknown } | null)?.ops;
      if (!Array.isArray(ops) || !ops.length) {
        return json({ ok: false, error: '缺少要应用的修改。' } satisfies StoreResponse, 400);
      }
      if (ops.length > MAX_OPS || !ops.every(isStoreOp)) {
        return json({ ok: false, error: '修改格式不正确。' } satisfies StoreResponse, 400);
      }
      try {
        const result = await runtime.applyOps(ops);
        const routing = await runtime.routingView();
        return json({ ok: result.ok, ...(result.error ? { error: result.error } : {}), routing } satisfies StoreResponse,
          result.ok ? 200 : 422);
      } catch {
        return json({ ok: false, error: '修改失败，请查看插件日志。' } satisfies StoreResponse, 500);
      }
    },
  };
}
