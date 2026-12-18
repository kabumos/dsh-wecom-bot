import type { HostContext, SessionEvent } from './dsh.js';

/**
 * Read one finalized assistant reply from the Session log, for re-sending it
 * to WeCom from the DSH page. The live Session's snapshot is the fast path;
 * a cold Session is read through DSH's persistence service. Only visible
 * text blocks are returned — the same text the chat's copy action copies.
 */

const WINDOW = 256;

interface LiveSession {
  snapshotEvents(): readonly SessionEvent[];
}

interface PersistenceHandle {
  read(offset?: number, length?: number): Promise<{ readonly events: readonly SessionEvent[] }>;
  close(): Promise<void>;
}

interface Persistence {
  open(id: string, access: 'read'): Promise<PersistenceHandle>;
}

function replyText(events: readonly SessionEvent[], messageId: string): string | undefined {
  for (const event of events) {
    if (event.type !== 'assistant/message') continue;
    const message = event.data?.message;
    if (message?.id !== messageId || !Array.isArray(message.content)) continue;
    return message.content
      .filter(block => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('')
      .trim();
  }
  return undefined;
}

/** The text of assistant message `messageId`, or undefined when the Session log has no such message. */
export async function findAssistantReply(
  ctx: Pick<HostContext, 'get'>, sessionId: string, messageId: string,
): Promise<string | undefined> {
  try {
    const live = (ctx.get?.('sessions') as { get?(id: string): unknown } | undefined)?.get?.(sessionId) as LiveSession | undefined;
    if (live && typeof live.snapshotEvents === 'function') {
      const found = replyText(live.snapshotEvents(), messageId);
      if (found !== undefined) return found;
    }
  } catch {
    // A Session that cannot be read live falls through to persistence.
  }
  const persistence = ctx.get?.('sessionPersistence') as Persistence | undefined;
  if (!persistence || typeof persistence.open !== 'function') return undefined;
  const handle = await persistence.open(sessionId, 'read');
  try {
    for (let from = 0; ; from += WINDOW) {
      const { events } = await handle.read(from, WINDOW);
      const found = replyText(events, messageId);
      if (found !== undefined) return found;
      if (events.length < WINDOW) return undefined;
    }
  } finally {
    await handle.close();
  }
}
