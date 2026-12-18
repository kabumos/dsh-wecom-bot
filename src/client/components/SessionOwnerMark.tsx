/** Session-list decoration: the operator's note for whoever owns the Session. */
import { useSyncExternalStore } from 'react';
import type { SessionOwnerStore } from '../session-owners.ts';

export interface SessionOwnerSlotProps {
  readonly sessionId: string;
  readonly owners: SessionOwnerStore;
}

function useOwnerLabel(owners: SessionOwnerStore, sessionId: string): string | undefined {
  const view = useSyncExternalStore(owners.subscribe, owners.getSnapshot, owners.getSnapshot);
  return view.owners[sessionId];
}

/** Compact trailing pill in a sidebar Session row. */
export function SessionOwnerRowMark({ sessionId, owners }: SessionOwnerSlotProps) {
  const label = useOwnerLabel(owners, sessionId);
  if (!label) return null;
  return (
    <span className="wcb-session-owner" title={`标记：${label}`} aria-label={`会话标记：${label}`}>
      {label}
    </span>
  );
}

/** Full note in the Session hover card, where a truncated pill can be read in full. */
export function SessionOwnerHoverMark({ sessionId, owners }: SessionOwnerSlotProps) {
  const label = useOwnerLabel(owners, sessionId);
  if (!label) return null;
  return <div className="wcb-session-owner-hover">用户：{label}</div>;
}
