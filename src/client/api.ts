/** Network helpers: the plugin's state route and DSH credential Remotes. */
import {
  RECONNECT_ROUTE, SESSION_OWNERS_ROUTE, SHARE_ROUTE, STORE_ROUTE, STATE_ROUTE, type BridgeStateView,
  type ReconnectResponse, type SessionOwnersView, type ShareRecipient, type ShareReplyResponse, type StoreOp,
  type StoreResponse,
} from '../shared/protocol.ts';
import type { CredentialInfo, CredentialsRemote, RemoteEnvelope } from './types.ts';

/** Document-relative, so it follows whatever base path serves the DSH GUI. */
export const STATE_URL = STATE_ROUTE.replace(/^\//, '');
export const STORE_URL = STORE_ROUTE.replace(/^\//, '');
export const SESSION_OWNERS_URL = SESSION_OWNERS_ROUTE.replace(/^\//, '');
export const SHARE_URL = SHARE_ROUTE.replace(/^\//, '');
export const RECONNECT_URL = RECONNECT_ROUTE.replace(/^\//, '');

export async function fetchState(refresh: boolean, signal?: AbortSignal): Promise<BridgeStateView> {
  const response = await fetch(`${STATE_URL}${refresh ? '?refresh=1' : ''}`, {
    credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}),
  });
  if (response.status === 401 || response.status === 403) throw new Error('DSH 登录已失效，请刷新页面。');
  if (response.status === 404) throw new Error('插件后台尚未加载新版本，请重启 DSH 后再试。');
  if (!response.ok) throw new Error(`插件状态读取失败（HTTP ${response.status}）。`);
  return await response.json() as BridgeStateView;
}

/** Small authenticated read used by the sidebar; failures leave the last known markers in place. */
export async function fetchSessionOwners(signal?: AbortSignal): Promise<SessionOwnersView> {
  const response = await fetch(SESSION_OWNERS_URL, {
    credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`会话标记读取失败（HTTP ${response.status}）。`);
  const body = await response.json() as Partial<SessionOwnersView>;
  const owners: Record<string, string> = {};
  if (body && typeof body.owners === 'object' && body.owners && !Array.isArray(body.owners)) {
    for (const [sessionId, label] of Object.entries(body.owners)) {
      if (typeof label === 'string' && label) owners[sessionId] = label;
    }
  }
  return { owners };
}

/** Ask the Host to re-send one finalized assistant reply to WeCom. */
export async function shareReplyToWecom(
  sessionId: string, messageId: string, recipient?: ShareRecipient,
): Promise<ShareReplyResponse> {
  let response: Response;
  try {
    response = await fetch(SHARE_URL, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, messageId, ...(recipient ? { recipient } : {}) }),
    });
  } catch {
    return { ok: false, error: '无法连接插件后台，请确认 DSH 仍在运行。' };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, error: 'DSH 登录已失效，请刷新页面。' };
  if (response.status === 404) return { ok: false, error: '插件后台尚未加载新版本，请重启 DSH 后再试。' };
  let body: Partial<ShareReplyResponse> | undefined;
  try {
    body = await response.json() as Partial<ShareReplyResponse>;
  } catch {
    body = undefined;
  }
  if (!response.ok || (!body?.ok && !body?.needsRecipient)) {
    const error = typeof body?.error === 'string' && body.error ? body.error : `发送失败（HTTP ${response.status}）。`;
    return { ok: false, error };
  }
  if (body?.needsRecipient) {
    const candidates = Array.isArray(body.candidates) ? body.candidates.filter(item => (
      item && typeof item === 'object'
      && (item.kind === 'user' || item.kind === 'group')
      && typeof item.id === 'string' && typeof item.label === 'string'
      && typeof item.admin === 'boolean'
    )) : [];
    return { ok: false, needsRecipient: true, candidates };
  }
  return { ok: true, ...(typeof body?.sentTo === 'string' ? { sentTo: body.sentTo } : {}) };
}

/** Ask the Host to rebuild the WeCom connection with a fresh client. */
export async function reconnectBot(): Promise<ReconnectResponse> {
  let response: Response;
  try {
    response = await fetch(RECONNECT_URL, { method: 'POST', credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return { ok: false, error: '无法连接插件后台，请确认 DSH 仍在运行。' };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, error: 'DSH 登录已失效，请刷新页面。' };
  if (response.status === 404) return { ok: false, error: '插件后台尚未加载新版本，请重启 DSH 后再试。' };
  let body: Partial<ReconnectResponse> | undefined;
  try {
    body = await response.json() as Partial<ReconnectResponse>;
  } catch {
    body = undefined;
  }
  if (!response.ok || !body?.ok) {
    const error = typeof body?.error === 'string' && body.error ? body.error : `重新连接失败（HTTP ${response.status}）。`;
    return { ok: false, error };
  }
  return { ok: true };
}

/** Apply group/member edits immediately; the Host answers with the fresh table. */
export async function postStore(ops: readonly StoreOp[]): Promise<StoreResponse> {
  let response: Response;
  try {
    response = await fetch(STORE_URL, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops }),
    });
  } catch {
    throw new Error('无法连接插件后台，请确认 DSH 仍在运行。');
  }
  if (response.status === 401 || response.status === 403) throw new Error('DSH 登录已失效，请刷新页面。');
  if (response.status === 404) throw new Error('插件后台尚未加载新版本，请重启 DSH 后再试。');
  let body: StoreResponse | undefined;
  try {
    body = await response.json() as StoreResponse;
  } catch {
    throw new Error(`修改失败（HTTP ${response.status}）。`);
  }
  if (!body.ok) throw new Error(body.error ?? `修改失败（HTTP ${response.status}）。`);
  return body;
}

function unwrap<T>(result: T | RemoteEnvelope<T>): T | undefined {
  if (result && typeof result === 'object' && 'ok' in result && typeof (result as RemoteEnvelope<T>).ok === 'boolean') {
    const envelope = result as RemoteEnvelope<T>;
    if (!envelope.ok) throw new Error(envelope.error?.message ?? 'DSH 拒绝了请求');
    return envelope.value;
  }
  return result as T;
}

export async function describeCredential(remote: CredentialsRemote | undefined, ref: string): Promise<CredentialInfo | undefined> {
  if (!remote) return undefined;
  return unwrap(await remote.describe([ref]))?.[ref];
}

export async function storeCredential(remote: CredentialsRemote | undefined, ref: string, value: string): Promise<void> {
  if (!remote) throw new Error('DSH 凭据服务未连接。');
  const result = await remote.set(ref, value);
  if (result !== undefined) unwrap(result);
}
