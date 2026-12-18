/**
 * Assistant-message action: re-send this reply to WeCom from the DSH page, so
 * it can be read or forwarded in the WeCom conversation. The reply text is
 * read by the Host from the Session log; the browser only names the message.
 *
 * One reply goes to exactly one WeCom chat: its bound owner when there is
 * one, otherwise the operator picks one authorized member or administrator.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ShareCandidate, ShareRecipient, ShareReplyResponse } from '../../shared/protocol.ts';
import { IconPaperPlane } from './icons.tsx';
import { Dialog } from './ui.tsx';

export interface ShareActionInjected {
  share(messageId: string, recipient?: ShareRecipient): Promise<ShareReplyResponse>;
}

export interface ShareActionProps extends ShareActionInjected {
  readonly messageId: string;
}

/** How long 「已发送至企业微信」 stays beside the action. */
const SENT_RESET_MS = 3000;

export function ShareToWecom({ messageId, share }: ShareActionProps) {
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<readonly ShareCandidate[] | null>(null);
  const alive = useRef(true);
  const busy = useRef(false);
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    alive.current = false;
    if (reset.current !== undefined) clearTimeout(reset.current);
  }, []);

  const send = useCallback((recipient?: ShareRecipient) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setSent(false);
    setSentTo(null);
    setFailure(null);
    if (reset.current !== undefined) {
      clearTimeout(reset.current);
      reset.current = undefined;
    }
    void share(messageId, recipient).then((result) => {
      busy.current = false;
      if (!alive.current) return;
      setSending(false);
      if (result.ok) {
        setCandidates(null);
        setSent(true);
        setSentTo(result.sentTo ?? null);
        reset.current = setTimeout(() => {
          if (alive.current) { setSent(false); setSentTo(null); }
        }, SENT_RESET_MS);
      } else if (result.needsRecipient) {
        setCandidates(result.candidates ?? []);
        if (!result.candidates?.length) setFailure(result.error ?? '还没有已授权的成员或管理员，无法分享。');
      } else {
        setFailure(result.error ?? '发送失败，请稍后重试。');
      }
    }, () => {
      busy.current = false;
      if (!alive.current) return;
      setSending(false);
      setFailure('发送失败，请稍后重试。');
    });
  }, [share, messageId]);

  const onClick = useCallback(() => {
    setCandidates(null);
    send();
  }, [send]);

  const label = sending
    ? '正在发送至企业微信'
    : sent
      ? `已发送至企业微信${sentTo ? ` · ${sentTo}` : ''}`
      : '发送至企业微信';
  return (
    <>
      <Tooltip label={label} side="bottom">
        <button
          type="button"
          className="wcb-share-action"
          aria-label="发送至企业微信"
          disabled={sending}
          data-action-ongoing={sending ? '' : undefined}
          onClick={onClick}
        >
          <IconPaperPlane />
        </button>
      </Tooltip>
      {sent && <span className="wcb-share-status" role="status">已发送至企业微信{sentTo ? ` · ${sentTo}` : ''}</span>}
      {failure !== null && <span className="wcb-share-status" role="status">{failure}</span>}
      <Dialog
        open={candidates !== null}
        onClose={() => setCandidates(null)}
        title="选择企业微信收件人"
      >
        <p className="wcb-hint">
          这个会话没有唯一的专属人员。请选择一位接收人，只会发送给选中的这一位；对方可在企业微信中自行转发。
        </p>
        {candidates && candidates.length > 0 ? (
          <div className="wcb-picker-list" role="listbox" aria-label="收件人">
            {candidates.map(row => (
              <button
                key={`${row.kind}:${row.id}`}
                type="button"
                className="wcb-picker-row"
                role="option"
                aria-selected={false}
                disabled={sending}
                onClick={() => { setCandidates(null); send({ kind: row.kind, id: row.id }); }}
              >
                <span className="wcb-row-title">{row.label}</span>
                <span className="wcb-picker-hint">{row.admin ? '管理员' : row.kind === 'group' ? '群聊' : '成员'}</span>
              </button>
            ))}
          </div>
        ) : (
          <p className="wcb-hint">没有可选的收件人。</p>
        )}
      </Dialog>
    </>
  );
}
