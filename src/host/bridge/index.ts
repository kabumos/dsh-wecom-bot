import { randomUUID } from 'node:crypto';
import type { TemplateCard, WSClient, WsFrame } from '@wecom/aibot-node-sdk';

import { createCatalogService, type CatalogService } from '../catalog.js';
import type { BridgeSettings } from '../config.js';
import { bindingKey, bindingKeyFor } from '../store.js';
import type {
  ApprovalOutcome, ApprovalRequest, HostContext, Logger, QuestionAnswer, QuestionAnswerItem, QuestionRequest,
  PromptContentPart, PromptRequest, SessionEvent, SessionHandle, SettingsService,
} from '../dsh.js';
import { nullJournal, type Journal } from '../journal.js';
import { createObservationStore, type ObservationStore } from '../observation.js';
import { createRoundTracker, type Round, type RoundTracker } from '../rounds.js';
import { createStatusTracker, type StatusTracker } from '../status.js';
import type { TurnSummary } from '../turns.js';
import type { InteractionDelivery } from '../interaction-transport.js';
import type { Router } from '../routing.js';
import type { SessionOperations } from '../session-ops.js';
import type { SessionTitler } from '../session-title.js';
import type { WorkspaceService } from '../workspaces.js';
import { NOTIFY_MODES, type ShareCandidate, type ShareRecipient, type ShareReplyResponse } from '../../shared/protocol.js';
import { parseCommand, runCommand, createSessionForAdmin, sessionsForWorkspace, switchSessionForAdmin, type CommandServices, type TargetInfo } from './commands.js';
import { createAdminActionRegistry } from './admin-actions.js';
import { createSessionDirectory, type SessionDirectory } from './directory.js';
import { byteLength, limitBytes, MAX_INBOUND_BYTES, MAX_REPLY_BYTES, extractSessionPointer, splitMessage } from './format.js';
import { createReplayGuard, parseInbound, type InboundFile, type InboundImage, type InboundMessage } from './inbound.js';
import { downloadImages, ImageInputError, type ImageLimits } from './images.js';
import { downloadInboundFile, FileInputError, type DownloadedFile, type FileUploadsService, uploadFileToDsh } from './files.js';
import {
  approvalCard, approvalMemo, approvalSettledCards, closureOutcome, describeAnswers, questionBodyNotice, questionCard, questionCardKind,
  questionMemo, questionSettledCards, fileNoticeCard, fileRejectedCard, fileSubmittedNotice,
} from './notices.js';
import { createCardMemory, type CardMemo, type CardMemory } from './card-memory.js';
import { parseCardEvent, questionKey } from './cards.js';
import { createInteractionRegistry, type ArmedAnswer } from './interactions.js';
import {
  adminSelectionHintText, adminSettledCards, adminUnassignedText, approvalNotice, approvalWaitingNotice, code, inline, interactionIgnoredText,
  interactionSubmittedText, newSessionText, promptFailedNotice, questionNotice, reviewNotice, routingChangedText,
  sessionErrorNotice, sessionLabel, sessionSwitchedText, sharedReplyNotice, title, turnCompleteNotice, typeAnswerPrompt, unauthorizedText,
  notifySettledCards,
} from './notices.js';
import { ackSummary, createOutbox, type NoticeKind } from './outbox.js';
import { createAccessPolicy } from './policy.js';
import { createSelectionStore } from './selection.js';

/**
 * One live WeCom connection bound to one settings snapshot.
 *
 * The bridge owns the socket listeners, the access policy, the notification
 * queue and pending WeCom answers. Routing itself — which Session a
 * conversation owns — belongs to the Host-lifetime router, so replacing the
 * bridge (a Config change) never loses a binding or a pending round.
 *
 * Notification recipients are the conversations bound to the Session plus
 * every administrator whose Workspace scope covers it: unlike the previous
 * release this no longer depends on who has messaged the Bot since the
 * process started.
 */

export type BridgeClient = Pick<WSClient, 'on' | 'connect' | 'disconnect' | 'removeAllListeners' | 'sendMessage' | 'replyStream' | 'replyTemplateCard' | 'updateTemplateCard' | 'downloadFile'>;

export interface BridgeDeps {
  readonly ctx: Pick<HostContext, 'on' | 'sessionController' | 'get'>;
  readonly client: BridgeClient;
  readonly settings: BridgeSettings;
  readonly router: Router;
  readonly log?: Logger;
  readonly journal?: Journal;
  readonly observations?: ObservationStore;
  readonly rounds?: RoundTracker;
  readonly catalogs?: CatalogService;
  readonly status?: StatusTracker;
  /** DSH operations the Bot exposes (archive, compact, create). */
  readonly ops: SessionOperations;
  readonly workspaces: WorkspaceService;
  /** Removes secrets from SDK-provided text before it is shown or logged. */
  readonly scrub?: (text: string) => string;
  /** Runtime consumes Gateway events; do not claim the native Host waterfall. */
  readonly brokeredInteractions?: boolean;
  /** A deployment without the shared broker can notify, but must not claim dual-channel decisions. */
  readonly notificationOnly?: boolean;
  /** What was sent on each card, so a retired card can keep its content (default: this process only). */
  readonly cards?: CardMemory;
  /** Retires legacy synthetic titles so DSH names Sessions from their prompts. */
  readonly titles?: SessionTitler;
}

export interface Bridge {
  start(): () => void;
  handleFrame(frame: WsFrame): Promise<void>;
  /** Resolves once every queued message has been handled (see `serialize`). */
  whenIdle(): Promise<void>;
  /** Notify WeCom about a finished turn; resolves to the notified conversations. */
  onTurnEnd(session: SessionHandle, end: SessionEvent, summary: () => TurnSummary): Promise<readonly string[]>;
  onQuestion(request: QuestionRequest, next: () => Promise<QuestionAnswer>, delivery?: InteractionDelivery): Promise<QuestionAnswer>;
  onApproval(request: ApprovalRequest, next: () => Promise<ApprovalOutcome>, delivery?: InteractionDelivery): Promise<ApprovalOutcome>;
  onSessionError(sessionId: string): Promise<readonly string[]>;
  /**
   * Re-send one finalized assistant reply to the chats that receive this
   * Session's notices (its bindings and scoped administrators), so it can be
   * read or forwarded in WeCom. Only the reply's visible text is sent.
   */
  shareReply(sessionId: string, text: string, recipient?: ShareRecipient): Promise<ShareReplyResponse>;
  readonly directory: SessionDirectory;
  readonly observations: ObservationStore;
  readonly rounds: RoundTracker;

  /** Send one proactive message (used when the page authorizes somebody). */
  notify(chat: string, text: string, kind: NoticeKind): void;
  /**
   * Adopt edited settings without touching the socket. Administrators, the
   * notification scope, the question timeout and remote approvals are read per
   * message, so only the access policy has to be rebuilt here; replacing the
   * bridge is reserved for the connection identity (Bot ID, Secret, endpoint).
   */
  updateSettings(settings: BridgeSettings): void;
  /** Drop administrator switches when a chat is assigned, moved or removed. */
  resetRouting(chat: string): void;
}

export function createBridge(deps: BridgeDeps): Bridge {
  const { ctx, client, router } = deps;
  const log = deps.log ?? console;
  const journal = deps.journal ?? nullJournal;
  const observations = deps.observations ?? createObservationStore();
  const rounds = deps.rounds ?? createRoundTracker({ journal });
  const status = deps.status ?? createStatusTracker(journal);
  const scrub = deps.scrub ?? ((text: string) => text);
  const catalogs = deps.catalogs ?? createCatalogService({
    list: async signal => (await ctx.sessionController.list({}, signal)).items,
    registry: () => undefined,
  });

  // The bridge reads these on every message, so a settings edit is handed to
  // the running bridge rather than replacing it (see `updateSettings`).
  let settings = deps.settings;
  /** Muted administrators still get their own bound/selected Sessions. */
  const broadcastOff = (admin: string) => (settings.adminBroadcastMuted ?? []).includes(admin);
  /** Notices that need a person to answer or decide, kept by the `interactive` mode. */
  const INTERACTIVE_NOTICE_KINDS: ReadonlySet<NoticeKind> = new Set([
    'question', 'review', 'approval', 'approval-request', 'approval-waiting',
  ]);
  /**
   * Whether one chat may receive this kind of notice under that person's own
   * preference (`router.store.notifyMode`). Group chats have no personal
   * preference and keep `all`; system notices and manual shares never pass
   * through here. Evaluated at enqueue and again at send.
   */
  function canNotify(chat: string, kind: NoticeKind): boolean {
    if (kind === 'reply-share') return true;
    switch (router.store.notifyMode(chat)) {
      case 'all': return true;
      case 'interactive': return INTERACTIVE_NOTICE_KINDS.has(kind);
      case 'none': return false;
    }
  }
  const policyFor = () => createAccessPolicy(settings, {
    memberOf: message => router.store.get(bindingKeyFor(message))?.groupId,
  });
  let policy = policyFor();
  const directory = createSessionDirectory(catalogs, {
    allow: entry => policy.adminWorkspaceAllowed(entry.group.path),
  });
  const selection = createSelectionStore();
  const adminActions = createAdminActionRegistry();
  const interactions = createInteractionRegistry();
  const cards = deps.cards ?? createCardMemory();
  const outbox = createOutbox({ client, journal, log, status, allow: async notice => {
    if (!notice.sessionId) return (notice.kind !== 'admin' && notice.kind !== 'admin-card') || policy.isAdmin(notice.chat);
    if (notice.kind === 'reply-share') {
      // A manual share is addressed to one chosen chat (validated when sent);
      // it is never silenced by preferences or broadcasts, only by losing the
      // authorization that let the recipient receive it.
      return router.store.bindings().some(binding => binding.id === notice.chat) || policy.isAdmin(notice.chat);
    }
    if (!canNotify(notice.chat, notice.kind)) return false;
    const admin = policy.isAdmin(notice.chat);
    if (notice.interactionNonce && !interactions.isPending(notice.interactionNonce)) return false;
    // Approval recipients are scoped administrators only, never a bound member.
    const scopedAdmin = admin && await directory.permitted(notice.sessionId);
    const bound = router.forSession(notice.sessionId).some(binding => binding.id === notice.chat);
    const selected = scopedAdmin && selection.get(notice.chat, notice.chat) === notice.sessionId;
    const broadcasting = scopedAdmin && !broadcastOff(notice.chat);
    if (notice.kind === 'approval' || notice.kind === 'approval-request') {
      return scopedAdmin && (!broadcastOff(notice.chat) || bound || selected);
    }
    return bound || selected || broadcasting;
  } });
  const replay = createReplayGuard();
  const lifetime = new AbortController();
  let closed = false;
  let started = false;
  let displaced = false;
  let generation = 0;
  const routingGenerations = new Map<string, number>();

  const stale = (ticket: number) => closed || ticket !== generation;
  const parts = (message: InboundMessage) => ({ chat: message.chat, user: message.user, chatType: message.chatType });

  /** The Session a sender talks to right now, without creating anything. */
  async function currentTarget(message: InboundMessage): Promise<TargetInfo> {
    if (message.chatType === 'single' && policy.isAdmin(message.user)) {
      const choice = selection.get(message.chat, message.user);
      if (choice) {
        if (await directory.permitted(choice)) return { sessionId: choice, switched: true };
        selection.clear(message.chat, message.user);
      }
    }
    const key = bindingKeyFor(parts(message));
    const binding = router.store.get(key);
    const note = router.store.label(key);
    return {
      ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
      ...(binding ? { binding } : {}),
      ...(binding ? { group: router.store.group(binding.groupId) } : {}),
      ...(note ? { note } : {}),
      switched: false,
    };
  }

  /** The Session a prompt must go to; creates the binding's Session when needed. */
  async function routeTarget(message: InboundMessage): Promise<
    { readonly ok: true; readonly sessionId: string; valid(): boolean } | { readonly ok: false; readonly message: string }
  > {
    const switched = await currentTarget(message);
    if (switched.switched && switched.sessionId) {
      const sessionId = switched.sessionId;
      return { ok: true, sessionId, valid: () => policy.isAdmin(message.user)
        && selection.get(message.chat, message.user) === sessionId };
    }
    if (!switched.binding) return { ok: false, message: adminUnassignedText() };
    const routed = await router.route(parts(message), switched.binding.groupId);
    if (!routed.ok || !routed.sessionId) {
      return { ok: false, message: routed.message ?? '无法为你创建专属会话，请稍后重试。' };
    }
    if (routed.created) {
      journal.write({
        event: 'session.created', chatId: message.chat, userId: message.user,
        sessionId: routed.sessionId, binding: routed.binding ? bindingKey(routed.binding.kind, routed.binding.id) : undefined,
      });
    }
    const binding = routed.binding;
    return { ok: true, sessionId: routed.sessionId,
      valid: () => Boolean(binding && router.store.get(bindingKey(binding.kind, binding.id)) === binding),
    };
  }

  /**
   * Conversations that may receive automatic messages about this Session:
   * every binding pointing at it, plus the administrators whose Workspace
   * scope covers it. `reason` only labels the {@link journal} warning emitted
   * when nobody qualifies, which is the only trace of a skipped notice.
   */
  async function recipients(sessionId: string, reason: NoticeKind): Promise<string[]> {
    const chats = new Set<string>();
    for (const binding of router.forSession(sessionId)) chats.add(binding.id);
    if (settings.adminUserIds.length && await directory.permitted(sessionId)) {
      for (const admin of settings.adminUserIds) {
        if (!broadcastOff(admin) || selection.get(admin, admin) === sessionId) chats.add(admin);
      }
    }
    const unique = [...chats].filter(chat => canNotify(chat, reason));
    if (!unique.length) {
      journal.write({
        event: 'wecom.notify.skipped', level: 'warn', sessionId, reason,
        detail: 'no eligible recipient: no binding, no administrator scope, or personal notice preferences exclude everyone',
      });
    }
    return unique;
  }

  interface NotifyOptions {
    readonly sessionId?: string;
    readonly sessionTitle?: string | null;
    readonly interactionNonce?: string;
    readonly card?: TemplateCard;
    readonly memo?: CardMemo;
    readonly noFooter?: boolean;
  }

  function notify(chats: readonly string[], text: string, kind: NoticeKind, options: NotifyOptions = {}): void {
    const { sessionId, sessionTitle, interactionNonce, card, memo, noFooter } = options;
    // Personal notice preferences govern automatic notices about Sessions.
    // A notice with no Session is a system or command notice and is not filtered.
    const targets = sessionId ? chats.filter(chat => canNotify(chat, kind)) : chats;
    if (card && memo) targets.forEach((_, index) => cards.remember(index ? `${card.task_id}_${index}` : card.task_id!, memo));
    targets.forEach((chat, index) => outbox.enqueue({
      chat, text, kind, ...(sessionId ? { sessionId } : {}), ...(interactionNonce ? { interactionNonce } : {}),
      ...(sessionId && sessionTitle !== undefined ? { sessionTitle } : {}),
      ...(noFooter ? { noFooter: true } : {}),
      // WeCom refuses a task_id it has seen (errcode 42014), so every chat the
      // same request is announced to needs its own; the first keeps the plain one.
      ...(card ? { card: index ? { ...card, task_id: `${card.task_id}_${index}` } : card } : {}),
    }));
  }

  async function reply(message: InboundMessage, round: Round, text: string, fallback = false): Promise<void> {
    if (closed) return;
    const [content, ...continuations] = splitMessage(text, MAX_REPLY_BYTES);
    const streamId = `stream_${randomUUID()}`;
    const startedAt = Date.now();
    const meta = { roundId: round.id, chatId: message.chat, userId: message.user, reqId: message.reqId };
    try {
      const ack = await client.replyStream(message.frame, streamId, content, true);
      rounds.reply(round, content);
      journal.write({ event: 'wecom.reply', ...meta, request: { streamId, content, finish: true }, response: ackSummary(ack), ...(fallback ? { fallback: 'markdown' } : {}), durationMs: Date.now() - startedAt });
    } catch (error) {
      status.count('failures');
      log.warn('WeCom reply failed');
      journal.write({ event: 'wecom.reply', level: 'warn', ...meta, request: { streamId, content, finish: true }, error, durationMs: Date.now() - startedAt });
      return;
    }
    for (const part of continuations) {
      if (closed) return;
      const chunkStartedAt = Date.now();
      try {
        const ack = await client.sendMessage(message.chat, { msgtype: 'markdown', markdown: { content: part } });
        rounds.reply(round, part);
        journal.write({ event: 'wecom.reply', ...meta, continuation: true, request: { msgtype: 'markdown', content: part }, response: ackSummary(ack), durationMs: Date.now() - chunkStartedAt });
      } catch (error) {
        status.count('failures');
        log.warn('WeCom reply continuation failed');
        journal.write({ event: 'wecom.reply', level: 'warn', ...meta, continuation: true, request: { msgtype: 'markdown', content: part }, error, durationMs: Date.now() - chunkStartedAt });
        return;
      }
    }
  }

  /**
   * Answer a command with picker cards, one message instead of a text list
   * followed by a card: the first page is the passive reply itself, and only a
   * list longer than one card needs more messages. `text` is the numbered
   * fallback — it is sent only if WeCom refuses the card.
   */
  async function replyCards(
    message: InboundMessage, round: Round, text: string, cards: readonly TemplateCard[], cardLabel = '选择卡片',
  ): Promise<void> {
    if (closed) return;
    const content = limitBytes(text, MAX_REPLY_BYTES);
    const [first, ...restCards] = cards;
    if (!first) { await reply(message, round, text); return; }
    const startedAt = Date.now();
    const meta = { roundId: round.id, chatId: message.chat, userId: message.user, reqId: message.reqId };
    try {
      const ack = await client.replyTemplateCard(message.frame, first);
      rounds.reply(round, `（${cardLabel}：${first.main_title?.title ?? '卡片'}）`);
      journal.write({ event: 'wecom.reply', ...meta, request: { templateCard: first }, response: ackSummary(ack), durationMs: Date.now() - startedAt });
    } catch (error) {
      status.count('failures');
      log.warn('WeCom card reply failed; sending the text fallback instead');
      journal.write({ event: 'wecom.reply', level: 'warn', ...meta, request: { templateCard: first }, error, durationMs: Date.now() - startedAt });
      await reply(message, round, text, true);
      return;
    }
    // A list that needs several cards: the reply carried the first, the rest
    // follow as ordinary card messages.
    for (const card of restCards) notify([message.chat], content, 'admin-card', { card });
  }

  /** A file that never reached DSH still gets the upload card when it is switched on. */
  async function replyFileProblem(
    message: InboundMessage, round: Round, text: string, reason: string,
    known?: { readonly name: string; readonly bytes: number },
  ): Promise<void> {
    if (settings.fileUploadCardEnabled) {
      await replyCards(message, round, text, [fileRejectedCard(reason, known?.name, known?.bytes)], '文件提示卡片');
    } else {
      await reply(message, round, text);
    }
  }

  const commandServices: CommandServices = {
    // A getter, not the object: `updateSettings` replaces `policy`, and a
    // command must see the administrator list the operator just saved. Holding
    // the original object here made a promotion wait for a plugin restart.
    get policy() { return policy; },
    directory, selection, interactions, journal,
    adminActions,
    sessionController: ctx.sessionController,
    ops: deps.ops,
    workspaces: deps.workspaces,
    adminWorkspaces: router.store,
    notifyPreferences: router.store,
    current: currentTarget,
    async archiveSession(message, sessionId) {
      // Archive first: if DSH refuses, the binding must not be cleared.
      await deps.ops.archive(sessionId);
      selection.clear(message.chat, message.user);
      for (const binding of router.store.forSession(sessionId)) {
        await router.store.update(bindingKey(binding.kind, binding.id), { sessionId: '' });
        journal.write({
          event: 'binding.session.reset', binding: bindingKey(binding.kind, binding.id), sessionId, reason: 'archived-by-command',
        });
      }
    },
    stale: ticket => stale(ticket.bridge) || (routingGenerations.get(ticket.chat) ?? 0) !== ticket.routing,
    ticket: message => ({ bridge: generation, chat: message.chat, routing: routingGenerations.get(message.chat) ?? 0 }),
  };

  /**
   * DSH's 「繁忙时的发送行为」 (`ui-conversation.busyEnter`), read for every
   * plain message so a settings edit applies without rebuilding the bridge.
   * Queue is also the safe fallback when the setting is absent or unreadable.
   */
  function promptMode(): PromptRequest['mode'] {
    try {
      const forms = ctx.get?.('settings') as SettingsService | undefined;
      const entry = forms?.describe().find(row => row.ns === 'ui-conversation');
      const value = entry?.value as { readonly busyEnter?: unknown } | undefined;
      return value?.busyEnter === 'steer' ? 'steer' : 'queue';
    } catch {
      return 'queue';
    }
  }

  async function submitPrompt(
    message: InboundMessage, round: Round, content: string,
    images: readonly InboundImage[] = [], files: readonly InboundFile[] = [],
  ): Promise<void> {
    const ticket = generation;
    const target = await routeTarget(message);
    if (stale(ticket)) return;
    if (!target.ok) {
      await reply(message, round, target.message);
      rounds.complete(round, 'blocked', { response: { reason: 'route-failed' } });
      return;
    }
    const sessionId = target.sessionId;
    if (interactions.hasQuestion(sessionId)) {
      await reply(message, round, [
        title('⏸', '该会话正在等待回答提问'),
        '',
        '普通消息不会被当作答案。要回答：点提问卡片上的选项，或点「✏️ 自己回答」后再发文字；',
        `也可以回复 ${code('/answer 验证码 序号或文字')}。`,
      ].join('\n'));
      rounds.complete(round, 'blocked', { response: { reason: 'question-pending' } });
      return;
    }
    const info = await directory.describe(sessionId);
    round.sessionId = sessionId;
    round.sessionTitle = info.title;
    if (info.workspace) round.workspace = info.workspace;
    // Download and validate before the ACK so a bad image never registers a
    // submitted round. WeCom's image URL is short-lived (five minutes).
    let imageParts: Extract<PromptContentPart, { readonly type: 'image' }>[] = [];
    if (images.length) {
      try {
        const attachments = ctx.get?.('attachments') as { readonly imageLimits?: ImageLimits } | undefined;
        imageParts = await downloadImages(client, images, attachments?.imageLimits);
      } catch (error) {
        journal.write({
          event: 'wecom.image.failed', level: 'warn', roundId: round.id,
          sessionId, chatId: message.chat, userId: message.user, error,
        });
        const reason = error instanceof ImageInputError ? `${error.userMessage}\n\n` : '';
        await reply(message, round, `${title('⚠️', '无法提交图片')}\n\n${reason}请重发图片后再试。`);
        rounds.complete(round, 'blocked', { response: { reason: 'image-failed' } });
        return;
      }
    }
    let downloadedFile: DownloadedFile | undefined;
    let filePart: Extract<PromptContentPart, { readonly type: 'file' }> | undefined;
    if (files.length) {
      try {
        downloadedFile = await downloadInboundFile(client, files[0]!);
      } catch (error) {
        journal.write({
          event: 'wecom.file.failed', level: 'warn', roundId: round.id, stage: 'download',
          sessionId, chatId: message.chat, userId: message.user, error,
        });
        const reason = error instanceof FileInputError ? `${error.userMessage}\n\n` : '';
        await replyFileProblem(message, round, `${title('⚠️', '无法提交文件')}\n\n${reason}请重新发送文件后再试。`,
          reason.trim());
        rounds.complete(round, 'blocked', { response: { reason: 'file-failed' } });
        return;
      }
      try {
        const uploads = ctx.get?.('fileUploads') as FileUploadsService | undefined;
        filePart = await uploadFileToDsh(uploads, sessionId, downloadedFile, lifetime.signal);
      } catch (error) {
        journal.write({
          event: 'wecom.file.failed', level: 'warn', roundId: round.id, stage: 'upload',
          sessionId, chatId: message.chat, userId: message.user,
          file: { name: downloadedFile.name, bytes: downloadedFile.bytes }, error,
        });
        const reason = error instanceof FileInputError ? `${error.userMessage}\n\n` : '';
        await replyFileProblem(message, round, `${title('⚠️', '无法提交文件')}\n\n${reason}请稍后重试。`,
          reason.trim(), downloadedFile);
        rounds.complete(round, 'blocked', { response: { reason: 'file-upload-failed' } });
        return;
      }
    }
    // The callback req_id is short-lived: acknowledge before activating the Session.
    if (downloadedFile) {
      const fallbackText = fileSubmittedNotice(info.title, downloadedFile);
      if (settings.fileUploadCardEnabled) {
        await replyCards(message, round, fallbackText, [
          fileNoticeCard(downloadedFile.name, downloadedFile.bytes, downloadedFile.risks),
        ], '文件提示卡片');
      } else {
        await reply(message, round, fallbackText);
      }
    } else {
      await reply(message, round, [
        `${title('🚀', '已提交给 DSH')} · ${sessionLabel(info.title)}${imageParts.length ? `（含 ${imageParts.length} 张图片）` : ''}`,
        '> 本轮完成后我会在这里通知你；发送 /cancel 可以停止本轮。',
      ].join('\n'));
    }
    if (stale(ticket) || lifetime.signal.aborted || !policy.evaluate(parts(message)).accepted) {
      rounds.complete(round, 'interrupted');
      return;
    }
    if (!target.valid()) {
      await reply(message, round, routingChangedText());
      rounds.complete(round, 'interrupted');
      return;
    }
    const promptContent: PromptContentPart[] = [];
    if (content) promptContent.push({ type: 'text', text: content });
    promptContent.push(...imageParts);
    if (filePart) promptContent.push(filePart);
    const request = { requestId: randomUUID(), sessionId, mode: promptMode(), content: promptContent };
    // The image bytes are the user's content, not diagnostics: keep them out
    // of the journal while retaining what kind of image was submitted.
    const journalRequest = {
      ...request,
      content: promptContent.map(part => part.type === 'image'
        ? { type: 'image', mediaType: part.mediaType, ...(part.name ? { name: part.name } : {}), bytes: Buffer.byteLength(part.data, 'base64') }
        : part.type === 'file'
          ? { type: 'file', name: downloadedFile?.name, bytes: downloadedFile?.bytes, ...(downloadedFile?.risks.length ? { risks: downloadedFile.risks } : {}) }
          : part),
    };
    // Register first: the turn may end before prompt() resolves.
    rounds.awaitTurn(round, request.requestId);
    const startedAt = Date.now();
    const meta = { roundId: round.id, sessionId, requestId: request.requestId, chatId: message.chat, userId: message.user };
    try {
      const response = await ctx.sessionController.prompt(request, lifetime.signal);
      status.count('prompts');
      journal.write({ event: 'dsh.prompt', ...meta, request: journalRequest, response, durationMs: Date.now() - startedAt });
    } catch (error) {
      status.count('failures');
      journal.write({ event: 'dsh.prompt', level: 'warn', ...meta, request: journalRequest, error, durationMs: Date.now() - startedAt });
      rounds.complete(round, 'prompt-failed', { response: { error } });
      if (!stale(ticket)) {
        outbox.enqueue({
          chat: message.chat, text: promptFailedNotice(sessionId, info.title), kind: 'prompt-failed',
          sessionId, sessionTitle: info.title, roundIds: [round.id],
        });
      }
    }
    // Older Sessions were pinned to wecom-bot-<principal>; refreshing lets
    // DSH's automatic title generator replace it on this prompt.
    void deps.titles?.refreshLegacy(sessionId);
  }

  /**
   * Quoting (replying to) one of this Bot's own per-Session notices carries
   * that notice's embedded locator code (`定位码`) back on `quotedText`, even
   * though the WeCom callback never echoes the quoted message's id. Only an
   * administrator may act on it: for everyone else the message keeps going to
   * their own Session. An unresolved or missing quote changes nothing.
   */
  async function applyQuotedSession(message: InboundMessage, round: Round): Promise<void> {
    if (!message.quotedText) return;
    const hint = extractSessionPointer(message.quotedText);
    if (!hint) return;
    if (message.chatType !== 'single' || !policy.isAdmin(message.user)) {
      journal.write({
        event: 'wecom.quote', roundId: round.id, chatId: message.chat, userId: message.user,
        hint, outcome: 'not-admin',
      });
      return;
    }
    const resolved = await directory.resolve(hint);
    if (!resolved.ok) {
      journal.write({
        event: 'wecom.quote', level: 'debug', roundId: round.id,
        chatId: message.chat, userId: message.user, hint, outcome: resolved.reason,
      });
      return;
    }
    selection.set(message.chat, message.user, resolved.session.sessionId);
    journal.write({
      event: 'wecom.quote', roundId: round.id, chatId: message.chat, userId: message.user,
      hint, sessionId: resolved.session.sessionId,
    });
  }

  /**
   * One in-flight message per conversation, in arrival order.
   *
   * `handleFrame` awaits real work (routing store writes, Session creation,
   * the prompt) while the socket hands frames over as fast as WeCom sends
   * them. Two messages typed in a row therefore used to overlap: both saw a
   * member with no Session yet, both created one, and the second message was
   * submitted to a Session nobody was bound to — the person's two messages
   * ended up in two conversations in the sidebar. Serializing per chat keeps
   * the order someone typed in, without making one conversation wait behind
   * another's Session creation.
   */
  const chains = new Map<string, Promise<void>>();

  function serialize(chat: string, task: () => Promise<void>): Promise<void> {
    const previous = chains.get(chat) ?? Promise.resolve();
    // `then(task, task)`: a failed message must not stall the conversation.
    const run = previous.then(task, task);
    // The chain tail never rejects, so one bad frame cannot poison the queue;
    // the caller still sees the rejection.
    const tail = run.catch(() => {});
    chains.set(chat, tail);
    void tail.then(() => { if (chains.get(chat) === tail) chains.delete(chat); });
    return run;
  }

  /** Resolves once every queued message has been handled. */
  async function whenIdle(): Promise<void> {
    for (;;) {
      const pending = [...chains.values()];
      if (!pending.length) return;
      await Promise.all(pending);
    }
  }

  async function handleFrame(frame: WsFrame): Promise<void> {
    if (closed) return;
    const message = parseInbound(frame, settings.botId);
    if (!message) {
      journal.write({ event: 'wecom.message.ignored', level: 'debug', reason: 'invalid-or-foreign-frame', frame });
      return;
    }
    if (!replay.first(message.msgId)) {
      journal.write({ event: 'wecom.message.duplicate', level: 'debug', msgId: message.msgId, chatId: message.chat, userId: message.user });
      return;
    }
    return await serialize(message.chat, () => handleMessage(message));
  }

  async function handleMessage(message: InboundMessage): Promise<void> {
    // A queued message may wait out a bridge rebuild; drop it instead of
    // spending a round on a conversation that no longer has a live socket.
    if (closed) return;
    const decision = policy.evaluate(parts(message));
    observations.record({
      chat: message.chat, user: message.user, chatType: message.chatType,
      accepted: decision.accepted,
      // Only a refused message keeps its text, so the page can show the
      // operator what an unknown sender actually wrote.
      ...(message.text ? { text: message.text } : {}),
    });
    status.count('received');
    const round = rounds.begin({
      chatId: message.chat, userId: message.user, chatType: message.chatType, msgId: message.msgId,
      reqId: message.reqId, msgtype: message.msgtype, ...(message.text !== undefined ? { text: message.text } : {}),
    });
    journal.write({
      event: 'wecom.message', roundId: round.id,
      chatId: message.chat, userId: message.user, chatType: message.chatType, msgId: message.msgId, msgtype: message.msgtype,
      decision: decision.accepted ? 'accepted' : 'rejected', ...(decision.accepted ? {} : { reason: decision.reason }),
      frame: message.frame,
    });
    if (!decision.accepted) {
      // A refused sender is told once per message that it needs an operator:
      // the reply is the only way a person learns the Bot exists but will not
      // answer yet. The settings page lists it under 「未授权用户」, where
      // assigning it to a group is what authorizes it.
      status.count('rejected');
      await reply(message, round, unauthorizedText());
      rounds.complete(round, 'rejected', { response: { reason: decision.reason } });
      return;
    }
    // Only an explicit page assignment creates membership. Administrative
    // commands and plain messages must never implicitly add anyone to a group.
    const ticket = generation;
    if (stale(ticket)) return;
    const images = Array.isArray(message.images) ? message.images : [];
    const files = message.file ? [message.file] : [];
    const supported = message.msgtype === 'text' || message.msgtype === 'image'
      || message.msgtype === 'mixed' || message.msgtype === 'file';
    if (!supported) {
      await reply(message, round, `${title('⚠️', '目前只支持文本、图片和文件消息')}\n\n语音暂时无法提交给 DSH。`);
      rounds.complete(round, 'unsupported');
      return;
    }
    const content = message.text?.trim() ?? '';
    if (message.msgtype === 'file' && files.length === 0) {
      await replyFileProblem(message, round, `${title('⚠️', '无法提交文件')}\n\n文件消息缺少下载信息，请重新发送文件。`,
        '文件消息缺少下载信息，请重新发送文件。');
      rounds.complete(round, 'unsupported');
      return;
    }
    if (files.length > 0 && message.chatType !== 'single') {
      const reason = '文件只支持在单聊里发送，请私聊机器人上传。';
      await replyFileProblem(message, round, `${title('⚠️', '无法提交文件')}\n\n${reason}`, reason);
      rounds.complete(round, 'blocked', { response: { reason: 'file-private-only' } });
      return;
    }
    if (!content && images.length === 0 && files.length === 0) {
      await reply(message, round, `${title('⚠️', '消息内容为空')}\n\n发送文字内容即可继续这个会话。`);
      rounds.complete(round, 'unsupported');
      return;
    }
    if (byteLength(content) > MAX_INBOUND_BYTES) {
      await reply(message, round, title('⚠️', '消息过长') + '\n\n请缩短后再发送。');
      rounds.complete(round, 'blocked', { response: { reason: 'too-long' } });
      return;
    }
    await applyQuotedSession(message, round);
    if (stale(ticket)) return;
    if (images.length > 0 || files.length > 0) {
      await submitPrompt(message, round, content, images, files);
      return;
    }
    const command = parseCommand(content);
    // A person who tapped 「自己回答」 is answering with this very message —
    // unless they chose to send a command instead, which drops the intent.
    const armed = interactions.takeArmed(message.chat, message.user);
    if (armed && !command) {
      round.command = 'answer';
      await answerArmed(message, round, armed, content);
      rounds.complete(round, 'command');
      return;
    }
    if (command) {
      round.command = command.name;
      await runCommand(commandServices, {
        message, round,
        reply: text => reply(message, round, text),
        replyCards: (text, cards) => replyCards(message, round, text, cards),
      }, command);
      rounds.complete(round, 'command');
      return;
    }
    await submitPrompt(message, round, content);
  }

  /** The message that follows a tap on 「自己回答」: a free-text answer, never a prompt. */
  async function answerArmed(message: InboundMessage, round: Round, armed: ArmedAnswer, content: string): Promise<void> {
    const state = interactions.findQuestion(armed.nonce);
    const [current, ...rest] = armed.awaiting;
    if (!state?.active() || !current) {
      // The question was answered elsewhere or timed out: say so rather than
      // sending an answer to nobody as a brand new prompt.
      await reply(message, round, interactionIgnoredText());
      return;
    }
    const target = await currentTarget(message);
    const mayAnswer = target.sessionId === state.sessionId
      || (policy.isAdmin(message.user) && message.chatType === 'single' && await directory.permitted(state.sessionId));
    if (closed || !mayAnswer || !state.active()) {
      await reply(message, round, interactionIgnoredText());
      return;
    }
    // Verbatim, even when it looks like an option number; what the card already
    // fixed for this question (ticked next to 「其他」) is kept alongside it.
    const typed = { id: current.id, selected: [...current.picked], custom: content };
    const done = [...armed.done, typed];
    journal.write({ event: 'dsh.question.answer', source: 'typed', roundId: round.id, sessionId: state.sessionId, questionId: current.id, answer: typed, remaining: rest.length });
    if (rest.length) {
      interactions.arm(message.chat, message.user, { nonce: armed.nonce, done, awaiting: rest });
      const next = state.questions.findIndex(question => question.id === rest[0]!.id);
      await reply(message, round, typeAnswerPrompt(next + 1, rest.length));
      return;
    }
    const answers = state.questions.flatMap(question => done.filter(item => item.id === question.id));
    const result = await state.submit({ answers });
    await reply(message, round, result === 'closed' ? interactionIgnoredText()
      : result === 'submitted' ? interactionSubmittedText('question') : title('✅', '答案已提交给 DSH'));
  }

  const notifiedEnds = new WeakSet<object>();
  async function onTurnEnd(session: SessionHandle, end: SessionEvent, summary: () => TurnSummary): Promise<readonly string[]> {
    if (closed || notifiedEnds.has(end)) return [];
    notifiedEnds.add(end);
    const reason = end.data?.reason?.kind ?? 'unknown';
    // A GUI-origin error matters to scoped operators too, with no Bot round.
    if (reason !== 'completed' && reason !== 'error' && !rounds.hasPending(session.id)) return [];
    const kind = reason === 'error' ? 'session-error' : 'turn-complete';
    const chats = await recipients(session.id, kind);
    if (closed || !chats.length) return [];
    const info = await directory.describe(session.id);
    if (closed) return [];
    const turn = summary();
    const safe = turn.failure?.code ? { ...turn, failure: { ...turn.failure, code: scrub(turn.failure.code) } } : turn;
    notify(chats, turnCompleteNotice(safe, info), kind, { sessionId: session.id, sessionTitle: info.title });
    return chats;
  }

  async function onSessionError(sessionId: string): Promise<readonly string[]> {
    if (closed) return [];
    const chats = await recipients(sessionId, 'session-error');
    const info = await directory.describe(sessionId);
    if (closed) return [];
    notify(chats, sessionErrorNotice(sessionId, info.title, info.workspace), 'session-error', { sessionId, sessionTitle: info.title });
    return chats;
  }

  /** One authorized chat of a share candidate list: the note is its display name. */
  function shareCandidate(binding: { readonly kind: 'user' | 'group'; readonly id: string }): ShareCandidate {
    const note = router.store.label(bindingKey(binding.kind, binding.id));
    return {
      kind: binding.kind, id: binding.id, label: note || binding.id,
      admin: binding.kind === 'user' && policy.isAdmin(binding.id),
    };
  }

  /**
   * Every authorized member plus every administrator (not yet in a group),
   * then every authorized group chat. The caller drops the group chats when
   * there is only one person to send to.
   */
  function allShareCandidates(): ShareCandidate[] {
    const seen = new Set<string>();
    const people: ShareCandidate[] = [];
    const groups: ShareCandidate[] = [];
    for (const binding of router.store.bindings()) {
      const key = bindingKey(binding.kind, binding.id);
      if (seen.has(key)) continue;
      seen.add(key);
      (binding.kind === 'group' ? groups : people).push(shareCandidate(binding));
    }
    for (const admin of settings.adminUserIds) {
      const key = bindingKey('user', admin);
      if (seen.has(key)) continue;
      seen.add(key);
      people.push(shareCandidate({ kind: 'user', id: admin }));
    }
    return [...people, ...groups];
  }

  /**
   * Send one reply to exactly one chat: the bound owner when there is one, or
   * the recipient the page picked from the candidates. One recipient only, so
   * long split messages cannot multiply per-minute WeCom sends.
   */
  async function shareReply(sessionId: string, text: string, recipient?: ShareRecipient): Promise<ShareReplyResponse> {
    const rebuilding = { ok: false as const, error: '企业微信连接正在重建，请稍后重试。' };
    if (closed) return rebuilding;
    const info = await directory.describe(sessionId);
    if (closed) return rebuilding;
    const bound = router.store.forSession(sessionId).map(shareCandidate);
    let pool: ShareCandidate[];
    if (bound.length) {
      pool = bound;
    } else {
      const authorized = allShareCandidates();
      const people = authorized.filter(item => item.kind === 'user');
      // A deployment with exactly one person (the usual single-local case)
      // sends straight to that person: group chats only join the picker when
      // there is more than one person to choose between.
      pool = people.length === 1 ? people : authorized;
    }
    let chosen: ShareCandidate | undefined;
    if (recipient) {
      chosen = pool.find(item => item.kind === recipient.kind && item.id === recipient.id);
      if (!chosen) return { ok: false, error: '这个收件人不能接收该会话的分享，请重新选择。' };
    } else if (pool.length === 1) {
      chosen = pool[0]!;
    } else {
      if (!pool.length) return { ok: false, error: '还没有已授权的成员或管理员，无法分享。' };
      return { ok: false, needsRecipient: true, candidates: pool };
    }
    if (closed) return rebuilding;
    // Quoting continues the Session only for an administrator in a single chat,
    // so a plain recipient gets the reply without the pointer or the footer.
    const quote = chosen.kind === 'user' && policy.isAdmin(chosen.id);
    notify([chosen.id], sharedReplyNotice(sessionId, info.title, info.workspace, text, quote), 'reply-share', {
      sessionId, sessionTitle: info.title, ...(quote ? {} : { noFooter: true }),
    });
    return { ok: true, sentTo: chosen.label };
  }

  async function onQuestion(request: QuestionRequest, next: () => Promise<QuestionAnswer>, delivery?: InteractionDelivery): Promise<QuestionAnswer> {
    const sessionId = request.agent?.id;
    const ticket = generation;
    if (closed || !sessionId || !request.questions?.length || request.signal?.aborted) return next();
    const chats = await recipients(sessionId, 'question');
    if (stale(ticket) || request.signal?.aborted || !chats.length) return next();
    const info = await directory.describe(sessionId);
    if (stale(ticket) || request.signal?.aborted) return next();
    // A text reply cannot represent a plan review or content it never showed:
    // WeCom must not claim these, not even with a free-text answer.
    if (request.questions.some(q => q.intent?.kind === 'plan-review' || Boolean(q.detail))) {
      journal.write({ event: 'dsh.question', sessionId, delegated: 'review', questions: request.questions, chats });
      notify(chats, reviewNotice(sessionId, info.title), 'review', { sessionId, sessionTitle: info.title });
      return next();
    }
    if (deps.notificationOnly) {
      notify(chats, reviewNotice(sessionId, info.title), 'review', { sessionId, sessionTitle: info.title });
      return next();
    }
    const wait = interactions.waitQuestion(sessionId, request.questions, settings.answerTimeoutMs, request.signal, delivery, chats);
    if (!wait) return next();
    journal.write({ event: 'dsh.question', sessionId, nonce: wait.nonce, questions: request.questions, chats, timeoutMs: settings.answerTimeoutMs });
    // One question with options is answered on a card; anything else keeps the typed reply.
    const kind = questionCardKind(request.questions);
    const card = kind ? questionCard(info.title, request.questions, wait.nonce, settings.answerTimeoutMs) : undefined;
    // A checkbox or dropdown card cannot hold the whole question (see
    // `questionBodyNotice`): say it in full first, then send the controls.
    if (kind === 'checkbox' || kind === 'dropdowns') {
      notify(chats, questionBodyNotice(info.title, request.questions), 'question', { sessionId, sessionTitle: info.title, interactionNonce: wait.nonce });
    }
    notify(chats, questionNotice(sessionId, info.title, request.questions, wait.nonce, settings.answerTimeoutMs), 'question', {
      sessionId, sessionTitle: info.title, interactionNonce: wait.nonce, card,
      memo: card ? questionMemo(info.title, request.questions, wait.nonce, Date.now()) : undefined,
    });
    const answer = await wait.result;
    journal.write({ event: 'dsh.question.result', sessionId, nonce: wait.nonce, outcome: answer ? 'answered' : 'fallback', ...(answer ? { answer } : {}) });
    const said = answer ? describeAnswers(request.questions, answer.answers) : '';
    if (answer) {
      cards.close(wait.nonce, said ? { outcome: 'answered', summary: said } : { outcome: 'closed' });
      return answer;
    }
    // Nobody here decided (timed out, or the DSH page took it): the cards are
    // dead from now on, and say what the DSH page answers once it does.
    cards.close(wait.nonce, { outcome: 'closed' });
    const settled = await next();
    const later = describeAnswers(request.questions, settled.answers);
    if (later) cards.close(wait.nonce, { outcome: 'answered', summary: later });
    return settled;
  }

  /**
   * An approval answered with a card button instead of a typed code.
   *
   * The nonce rides in the card's `task_id`, so the same registry lookup and
   * the same administrator/private-chat checks as `/approve` apply. WeCom has
   * no disabled button: replacing the card with one that has none is what stops
   * a second tap, so the replacement must land inside the five seconds WeCom
   * allows — and the verdict is still spoken in text if that fails.
   */
  async function onNotifyCardEvent(
    frame: WsFrame,
    event: ReturnType<typeof parseCardEvent>,
    meta: Record<string, unknown>,
  ): Promise<void> {
    if (closed) return;
    // A preference belongs to one person and is only set from their own single
    // chat; a group chat id never equals a userid, so a card tapped there is
    // refused without touching anyone's setting.
    const entitled = event.chatId === event.userId
      && policy.evaluate({ chat: event.chatId, user: event.userId, chatType: 'single' }).accepted;
    if (!entitled) {
      journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-the-card-owner' });
      return;
    }
    if (event.action === 'cancel') {
      const mode = router.store.notifyMode(event.userId);
      await settleCard(frame, event.chatId, meta, notifySettledCards('cancelled', mode, event.taskId));
      return;
    }
    if (event.action !== 'option' || event.option === undefined) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'unknown-button' });
      return;
    }
    const mode = NOTIFY_MODES[event.option];
    if (!mode) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'unknown-option' });
      return;
    }
    await router.store.setNotifyMode(event.userId, mode);
    journal.write({ event: 'wecom.notify.set', ...meta, mode });
    await settleCard(frame, event.chatId, meta, notifySettledCards('saved', mode, event.taskId));
  }

  async function onCardEvent(frame: WsFrame): Promise<void> {
    const event = parseCardEvent(frame);
    const meta = { source: 'card', userId: event.userId, chatId: event.chatId, nonce: event.nonce, action: event.action ?? 'unknown' };
    if (!event.action || !event.nonce) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'unknown-button-or-task' });
      return;
    }
    if (event.kind === 'question') return onQuestionCardEvent(frame, event, meta);
    if (event.kind === 'admin') return onAdminCardEvent(frame, event, meta);
    if (event.kind === 'notify') return onNotifyCardEvent(frame, event, meta);
    const state = interactions.findApproval(event.nonce);
    const admin = settings.adminUserIds.includes(event.userId);
    // A card is replaced for every recipient of that chat, so a tap by anybody
    // else must not touch it: rewriting the card would wipe live buttons the
    // administrator still needs.
    //
    // A request that is already closed (answered on the DSH page, by text, or
    // timed out) has no pending state left, but its card is still live on the
    // phone. An administrator tapping it deserves a dead card, not silence.
    // (A tombstone is not required: the registry forgets after a while and on every restart.)
    const stale = !state && admin;
    if (!stale && (!state || !admin || !state.privateChats.has(event.chatId))) {
      journal.write({ event: 'wecom.card.rejected', ...meta, admin, reason: 'not-the-asking-administrator' });
      return;
    }
    // Another tap is already submitting: it will settle the card itself, and a
    // second replacement would overwrite its verdict with “expired”.
    if (state && !state.active()) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'already-submitting' });
      return;
    }
    // A card whose request is gone still has its record: how it ended, and what it said.
    const memo = cards.recall(event.taskId);
    let outcome = state ? 'ignored' : closureOutcome(memo?.closed).outcome;
    if (state?.active() && !closed) {
      const permitted = await directory.permitted(state.sessionId);
      if (permitted && !state.active() && !closed) {
        // Lost the race while checking scope: whoever won settles the card.
        journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'already-submitting' });
        return;
      }
      if (permitted && state.active() && !closed) {
        const verdict = event.action === 'approve' ? 'allowed-once' : 'rejected';
        const submission = await state.submit(verdict);
        outcome = submission === 'closed' ? 'ignored' : verdict;
      }
    }
    journal.write({ event: 'dsh.approval.answer', ...meta, sessionId: state?.sessionId, toolName: state?.toolName, outcome, admin });
    await settleCard(frame, event.chatId, meta, approvalSettledCards(outcome, state?.toolName, event.taskId, memo));
  }

  /**
   * Replace a tapped card with one that has no live buttons; if WeCom refuses
   * every replacement, say the verdict in text so the tap is never silent.
   */
  async function settleCard(frame: WsFrame, chatId: string, meta: Record<string, unknown>, candidates: readonly TemplateCard[]): Promise<void> {
    for (const [index, card] of candidates.entries()) {
      try {
        await client.updateTemplateCard(frame, card);
        journal.write({ event: 'wecom.card.updated', ...meta, index, cardType: card.card_type });
        return;
      } catch (error) {
        journal.write({ event: 'wecom.card.update.failed', level: 'warn', ...meta, index, cardType: card.card_type, error });
      }
    }
    const settled = candidates[0]!;
    try {
      await client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: `${settled.main_title?.title ?? ''} · ${settled.main_title?.desc ?? ''}` } });
      journal.write({ event: 'wecom.card.text-fallback', ...meta });
    } catch (error) {
      journal.write({ event: 'wecom.card.lost', level: 'warn', ...meta, error });
    }
  }

  /**
   * A question answered on its card: a button, ticked boxes, or dropdowns.
   *
   * Unlike an approval, the chat may be a group, so a tap is only honoured when
   * it comes from a chat the question was announced to, by somebody the access
   * policy lets talk there, while the Session is still that chat's (or an
   * administrator's, in a private chat, within scope) at the moment of the tap.
   *
   * What a tap means is decided first (`plan`), then done: an answer is
   * submitted, a typed answer is asked for, or the person is told what is
   * missing. A frame this plugin cannot read is never guessed at.
   */
  async function onQuestionCardEvent(frame: WsFrame, event: ReturnType<typeof parseCardEvent>, meta: Record<string, unknown>): Promise<void> {
    const state = interactions.findQuestion(event.nonce);
    const chatType = event.chatId === event.userId ? 'single' : 'group';
    const entitled = policy.evaluate({ chat: event.chatId, user: event.userId, chatType }).accepted;
    const tell = (text: string) => client.sendMessage(event.chatId, { msgtype: 'markdown', markdown: { content: text } }).catch(() => undefined);
    // A card outlives its question — answered elsewhere, timed out, or lost with
    // a restart — and is still live on the phone. Whoever may talk in that chat
    // deserves a dead card, not WeCom's bare 「ok」; anybody else changes nothing.
    if (!state) {
      if (!entitled) {
        journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-in-the-asked-chat' });
        return;
      }
      journal.write({ event: 'wecom.card.stale', ...meta, closed: interactions.wasClosed(event.nonce) });
      const memo = cards.recall(event.taskId);
      const ended = closureOutcome(memo?.closed);
      await settleCard(frame, event.chatId, meta, questionSettledCards(ended.outcome, ended.summary, event.taskId, memo));
      return;
    }
    if (!entitled || !state.chats.has(event.chatId)) {
      journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-in-the-asked-chat' });
      return;
    }
    if (!state.active()) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'already-submitting' });
      return;
    }
    const boundHere = router.forSession(state.sessionId).some(binding => binding.id === event.chatId);
    const adminHere = chatType === 'single' && policy.isAdmin(event.userId) && await directory.permitted(state.sessionId);
    if (closed || !(boundHere || adminHere) || !state.active()) {
      journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-bound-to-this-chat' });
      return;
    }

    const questions = state.questions;
    const label = (question: { readonly options?: readonly { readonly label: string }[] }, index: number) => question.options?.[index]?.label;
    type Plan =
      | { readonly kind: 'answers'; readonly answers: QuestionAnswerItem[]; readonly summary: string }
      | { readonly kind: 'type'; readonly done: QuestionAnswerItem[]; readonly awaiting: { id: string; picked: string[] }[] }
      | { readonly kind: 'hint'; readonly text: string; readonly detail: string; readonly unreadable: boolean };
    const hint = (text: string, detail: string, unreadable = false): Plan => ({ kind: 'hint', text, detail, unreadable });
    const unreadable = (): Plan => hint('没能读取卡片上的选择，请改为回复文字作答', `也可以回复 ${code(`/answer ${state.nonce} ${questions.length === 1 ? '序号' : '题号 序号'}`)}。`, true);
    let plan: Plan | undefined;

    if (questions.length === 1) {
      const question = questions[0]!;
      if (event.action === 'option' && event.option !== undefined && label(question, event.option) !== undefined) {
        plan = { kind: 'answers', answers: [{ id: question.id, selected: [label(question, event.option)!] }], summary: label(question, event.option)! };
      } else if (event.action === 'other') {
        plan = { kind: 'type', done: [], awaiting: [{ id: question.id, picked: [] }] };
      } else if (event.action === 'submit') {
        const picked = (event.selected ?? []).flatMap(index => label(question, index) === undefined ? [] : [label(question, index)!]);
        if (event.selected === undefined) plan = unreadable();
        else if (event.other) {
          // Ticked next to 「其他」: what was ticked is kept, the typed text is added to it.
          plan = question.multiSelect || !picked.length
            ? { kind: 'type', done: [], awaiting: [{ id: question.id, picked }] }
            : hint('这道题只能选择一个选项', '取消其他选项后再点「提交」。');
        } else if (!picked.length) plan = hint('还没有勾选任何选项', `也可以回复 ${code(`/answer ${state.nonce} 序号`)}。`);
        else if (!question.multiSelect && picked.length > 1) plan = hint('这道题只能选择一个选项', `也可以回复 ${code(`/answer ${state.nonce} 序号`)}。`);
        else plan = { kind: 'answers', answers: [{ id: question.id, selected: picked }], summary: picked.join('、') };
      }
    } else if (event.action === 'submit') {
      const chosen = event.chosen;
      const unset = chosen === undefined ? [] : questions.flatMap((q, n) => {
        const value = chosen[questionKey(n)];
        return value === 'other' || (typeof value === 'number' && label(q, value) !== undefined) ? [] : [n + 1];
      });
      if (chosen === undefined) plan = unreadable();
      else if (unset.length) plan = hint(`还没有选择：问题 ${unset.join('、')}`, '每道题都选好后再点「提交」。');
      else {
        const done: QuestionAnswerItem[] = [];
        const awaiting: { id: string; picked: string[] }[] = [];
        questions.forEach((q, n) => {
          const value = chosen[questionKey(n)];
          if (value === 'other') awaiting.push({ id: q.id, picked: [] });
          else done.push({ id: q.id, selected: [label(q, value as number)!] });
        });
        plan = awaiting.length ? { kind: 'type', done, awaiting }
          : { kind: 'answers', answers: done, summary: done.map((answer, n) => `${n + 1}. ${answer.selected[0]}`).join('；') };
      }
    }

    if (!plan) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'unknown-button-or-task' });
      return;
    }
    if (plan.kind === 'hint') {
      journal.write({ event: 'wecom.card.unreadable', level: plan.unreadable ? 'warn' : 'info', ...meta, sessionId: state.sessionId, reason: plan.text, ...(plan.unreadable ? { frame: frame.body } : {}) });
      await tell(`${title('⚠️', plan.text)}\n> ${plan.detail}`);
      return;
    }
    if (plan.kind === 'type') {
      // A card cannot take typed text: the person's next plain message in this
      // chat becomes the answer. The card keeps its controls, so they can still
      // change their mind and tap an option.
      interactions.arm(event.chatId, event.userId, { nonce: state.nonce, done: plan.done, awaiting: plan.awaiting });
      const first = questions.findIndex(question => question.id === plan.awaiting[0]!.id);
      journal.write({ event: 'dsh.question.armed', ...meta, sessionId: state.sessionId, questionIds: plan.awaiting.map(entry => entry.id) });
      await tell(typeAnswerPrompt(questions.length > 1 ? first + 1 : undefined, plan.awaiting.length));
      return;
    }
    const submission = await state.submit({ answers: plan.answers });
    const outcome = submission === 'closed' ? 'ignored' : 'answered';
    journal.write({ event: 'dsh.question.answer', ...meta, source: 'card', sessionId: state.sessionId, questionId: questions[0]?.id, outcome, ...(outcome === 'answered' ? { answer: plan.summary } : {}) });
    await settleCard(frame, event.chatId, meta, questionSettledCards(outcome, plan.summary, event.taskId, cards.recall(event.taskId)));
  }

  /**
   * An administrator answering a `/new` or `/session` picker card.
   *
   * The card's `task_id` carries the nonce of one page of a group, and the
   * group remembers the choices. A tap is honoured only from the same
   * administrator in the same private chat; a forwarded copy, a demoted
   * administrator or a different chat changes nothing. A card that outlived
   * its group is still replaced by a dead card, so no tap is ever silent.
   */
  async function onAdminCardEvent(
    frame: WsFrame,
    event: ReturnType<typeof parseCardEvent>,
    meta: Record<string, unknown>,
  ): Promise<void> {
    if (closed) return;
    const ticket = generation;
    const tell = (text: string): void => notify([event.chatId], text, 'admin-card');
    const entitled = policy.isAdmin(event.userId) && event.chatId === event.userId;
    const found = adminActions.find(event.nonce);

    if (!found) {
      if (!entitled) {
        journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-the-asking-administrator' });
        return;
      }
      const ended = adminActions.outcome(event.nonce);
      if (!ended) {
        journal.write({ event: 'wecom.card.stale', ...meta });
        await settleCard(frame, event.chatId, meta, adminSettledCards('expired', undefined, event.taskId));
        return;
      }
      if (ended.group.chat !== event.chatId || ended.group.user !== event.userId) {
        journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-the-asking-chat' });
        return;
      }
      journal.write({ event: 'wecom.card.stale', ...meta, outcome: ended.outcome });
      await settleCard(frame, event.chatId, meta, adminSettledCards(ended.outcome, ended.summary, event.taskId));
      return;
    }

    const { group } = found;
    if (!entitled || group.chat !== event.chatId || group.user !== event.userId) {
      journal.write({ event: 'wecom.card.rejected', ...meta, reason: 'not-the-asking-administrator' });
      return;
    }
    // A routing edit also invalidates the choice: the next message must not
    // land in a Session chosen against the old membership.
    const routing = routingGenerations.get(group.chat) ?? 0;
    const current = () => !closed && generation === ticket && (routingGenerations.get(group.chat) ?? 0) === routing;

    if (event.action === 'cancel') {
      if (!adminActions.begin(event.nonce)) {
        journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'already-submitting' });
        return;
      }
      adminActions.complete(group.id, 'cancelled');
      tell(title('↩️', '已取消本次选择'));
      await settleCard(frame, event.chatId, meta, adminSettledCards('cancelled', undefined, event.taskId));
      return;
    }

    const options = group.kind === 'workspace' ? group.workspaces : group.sessions;
    let index: number | undefined;
    if (event.action === 'option') {
      index = event.option;
    } else if (event.action === 'submit') {
      if (event.selected === undefined) { tell(adminSelectionHintText('unreadable')); return; }
      if (!event.selected.length) { tell(adminSelectionHintText('none')); return; }
      if (event.selected.length > 1) { tell(adminSelectionHintText('many')); return; }
      index = event.selected[0];
    } else {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'unknown-button' });
      return;
    }
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= options.length) {
      tell(adminSelectionHintText('unreadable'));
      return;
    }
    if (!adminActions.begin(event.nonce)) {
      journal.write({ event: 'wecom.card.ignored', level: 'debug', ...meta, reason: 'already-submitting' });
      return;
    }

    if (group.kind === 'workspace') {
      const picked = group.workspaces[index]!;
      if (group.purpose === 'new') {
        try {
          const created = await createSessionForAdmin(commandServices, {
            chat: group.chat, user: group.user, workspace: picked.path,
          }, current);
          if (!created || !current()) { adminActions.release(event.nonce); return; }
          adminActions.complete(group.id, 'created', picked.title);
          tell(newSessionText(created.workspaceTitle, created.sessionId));
          await settleCard(frame, event.chatId, meta, adminSettledCards('created', picked.title, event.taskId));
        } catch (error) {
          adminActions.release(event.nonce);
          journal.write({ event: 'wecom.admin.create.failed', level: 'warn', ...meta, error });
          if (current()) {
            tell([title('⚠️', '新建会话失败'), '', inline(error instanceof Error ? error.message : String(error), 300)].join('\n'));
          }
        }
        return;
      }
      try {
        const stage = await sessionsForWorkspace(commandServices, {
          chat: group.chat, user: group.user, workspace: picked, groupId: group.id,
          ...(group.currentSessionId ? { currentId: group.currentSessionId } : {}),
        }, current);
        if (!stage || !current()) return;
        if (!stage.cards.length) {
          tell(stage.text);
        } else {
          for (const card of stage.cards) {
            notify([event.chatId], stage.text, 'admin-card', { card });
          }
        }
        await settleCard(frame, event.chatId, meta, adminSettledCards('selected', picked.title, event.taskId));
      } catch (error) {
        adminActions.release(event.nonce);
        journal.write({ event: 'wecom.admin.sessions.failed', level: 'warn', ...meta, error });
        if (current()) {
          tell([title('⚠️', '读取 DSH 会话列表失败'), '', '请稍后重试，或到 DSH 页面查看。'].join('\n'));
        }
      }
      return;
    }

    const picked = group.sessions[index]!;
    const switched = await switchSessionForAdmin(commandServices, {
      chat: group.chat, user: group.user, sessionId: picked.sessionId,
    }, current);
    if (!switched) {
      if (!current()) return;
      journal.write({ event: 'wecom.admin.switch.refused', ...meta, sessionId: picked.sessionId });
      adminActions.complete(group.id, 'expired');
      tell(title('⚠️', '该会话已不可用') + '\n> 它可能已归档，或不在当前管理员的 Workspace 范围内。');
      await settleCard(frame, event.chatId, meta, adminSettledCards('expired', undefined, event.taskId));
      return;
    }
    adminActions.complete(group.id, 'switched', picked.title ?? picked.sessionId);
    tell(sessionSwitchedText(picked.title, picked.workspace, picked.sessionId));
    await settleCard(frame, event.chatId, meta, adminSettledCards('switched', picked.title ?? picked.sessionId, event.taskId));
  }

  async function onApproval(request: ApprovalRequest, next: () => Promise<ApprovalOutcome>, delivery?: InteractionDelivery): Promise<ApprovalOutcome> {
    const sessionId = request.agent?.id;
    if (closed || !sessionId) return next();
    // A tool call belongs to whoever operates the deployment, not to the person
    // whose message triggered it: every administrator is told, no group member
    // (and no non-administrator private chat) ever is.
    const ticket = generation;
    const info = await directory.describe(sessionId);
    const permitted = await directory.permitted(sessionId);
    if (stale(ticket) || request.signal?.aborted) return next();
    const boundChats = new Set(router.forSession(sessionId).map(binding => binding.id));
    const admins = permitted
      ? settings.adminUserIds.filter(admin => canNotify(admin, 'approval')
        && (!broadcastOff(admin) || boundChats.has(admin) || selection.get(admin, admin) === sessionId))
      : [];
    if (!admins.length) {
      journal.write({ event: 'dsh.approval', sessionId, toolName: request.toolName, remote: false, chats: [] });
      return next();
    }
    const meta = { sessionId, toolName: request.toolName, ...(request.callId ? { callId: request.callId } : {}) };
    // Whoever the Session is bound to and is not an administrator cannot approve,
    // but is told what is being asked and that an administrator has been asked.
    const waiting = [...new Set(router.forSession(sessionId).map(binding => binding.id))].filter(chat => !admins.includes(chat));
    const tellWaiting = (nonce?: string) => notify(waiting, approvalWaitingNotice(info.title, request), 'approval-waiting', {
      sessionId, sessionTitle: info.title, interactionNonce: nonce,
    });
    if (deps.notificationOnly) {
      journal.write({ event: 'dsh.approval', ...meta, remote: false, chats: admins });
      tellWaiting();
      notify(admins, approvalNotice(sessionId, info.title, request), 'approval', { sessionId, sessionTitle: info.title });
      return next();
    }
    const wait = interactions.waitApproval(sessionId, {
      toolName: request.toolName, privateChats: admins, ...(request.callId ? { callId: request.callId } : {}),
    }, settings.approvalTimeoutMs, request.signal, delivery);
    if (!wait) {
      tellWaiting();
      notify(admins, approvalNotice(sessionId, info.title, request), 'approval', { sessionId, sessionTitle: info.title });
      return next();
    }
    journal.write({ event: 'dsh.approval', ...meta, remote: true, nonce: wait.nonce, chats: admins, timeoutMs: settings.approvalTimeoutMs });
    // Tied to the nonce: if the request is settled before this is sent, it is dropped.
    tellWaiting(wait.nonce);
    notify(admins, approvalNotice(sessionId, info.title, request, wait.nonce, settings.approvalTimeoutMs), 'approval-request', {
      sessionId, sessionTitle: info.title, interactionNonce: wait.nonce,
      card: approvalCard(info.title, request, wait.nonce, settings.approvalTimeoutMs),
      memo: approvalMemo(info.title, request, wait.nonce, Date.now()),
    });
    const outcome = await wait.result;
    journal.write({ event: 'dsh.approval.result', ...meta, nonce: wait.nonce, outcome: outcome ?? 'fallback' });
    if (outcome) {
      cards.close(wait.nonce, { outcome });
      return outcome;
    }
    cards.close(wait.nonce, { outcome: 'closed' });
    const settled = await next();
    cards.close(wait.nonce, { outcome: settled });
    return settled;
  }

  function start(): () => void {
    if (closed || started) throw new Error('WeCom bridge cannot be started twice');
    started = true;
    generation++;
    status.set('connecting');
    client.on('connected', () => journal.write({ event: 'wecom.socket', state: 'connected' }));
    client.on('authenticated', () => {
      displaced = false;
      status.set('online');
      outbox.setOnline(true);
    });
    client.on('reconnecting', (attempt: number) => {
      if (!displaced) status.set('reconnecting', `第 ${attempt} 次重连`);
    });
    client.on('disconnected', (reason: string) => {
      outbox.setOnline(false);
      if (!displaced) status.set('offline', scrub(String(reason ?? '')).slice(0, 200) || undefined);
    });
    client.on('error', (error: Error) => {
      outbox.setOnline(false);
      log.warn('WeCom socket error (details in the plugin journal)');
      status.set('error', scrub(error?.message ?? String(error)).slice(0, 200));
    });
    client.on('event.disconnected_event', () => {
      displaced = true;
      outbox.setOnline(false);
      log.warn('WeCom Bot was taken over by another connection; resolve the duplicate before reconnecting');
      status.set('displaced', '同一个 Bot 在别处建立了新连接，本连接已被断开');
    });
    client.on('event', (frame: WsFrame) => journal.write({ event: 'wecom.event', level: 'debug', frame }));
    client.on('event.template_card_event', (frame: WsFrame) => {
      void onCardEvent(frame).catch(error => {
        log.warn('WeCom card event failed (details in the plugin journal)');
        journal.write({ event: 'bridge.error', level: 'error', stage: 'card', error });
      });
    });
    client.on('message', (frame: WsFrame) => {
      void handleFrame(frame).catch(error => {
        log.error('WeCom callback failed (details in the plugin journal)');
        journal.write({ event: 'bridge.error', level: 'error', stage: 'message', error });
      });
    });
    const offQuestion = deps.brokeredInteractions ? undefined : ctx.on('user-questions/request', onQuestion);
    const offApproval = deps.brokeredInteractions ? undefined : ctx.on('approval/request', onApproval);
    const stop = (): void => {
      if (closed) return;
      closed = true;
      generation++;
      lifetime.abort();
      interactions.cancelAll();
      adminActions.cancelAll();
      outbox.clear();
      offQuestion?.();
      offApproval?.();
      try { client.disconnect(); } catch { log.warn('WeCom disconnect failed'); }
      try { client.removeAllListeners(); } catch { log.warn('WeCom listener cleanup failed'); }
    };
    try {
      client.connect();
    } catch (error) {
      stop();
      status.set('error', scrub(error instanceof Error ? error.message : String(error)).slice(0, 200));
      throw new Error('WeCom connection failed');
    }
    return stop;
  }

  return {
    start, handleFrame, whenIdle, onTurnEnd, onQuestion, onApproval, onSessionError, shareReply, directory, observations, rounds,
    updateSettings(next) {
      const adminsChanged = JSON.stringify(settings.adminUserIds) !== JSON.stringify(next.adminUserIds);
      const scopeChanged = JSON.stringify(settings.adminWorkspaces) !== JSON.stringify(next.adminWorkspaces);
      const broadcastChanged = JSON.stringify(settings.adminBroadcastMuted) !== JSON.stringify(next.adminBroadcastMuted);
      if (adminsChanged || scopeChanged || broadcastChanged) {
        // Invalidate operations still awaiting a catalog read or passive ACK;
        // do not interrupt turns DSH has already accepted or drop the socket.
        generation++;
      }
      if (adminsChanged || scopeChanged) {
        for (const id of settings.adminUserIds) if (!next.adminUserIds.includes(id)) selection.clearChat(id);
      }
      if (adminsChanged || scopeChanged || broadcastChanged) {
        // An old nonce must not survive an approval-policy change. Questions
        // keep their original deadline; a new wait reads the new timeout.
        for (const pending of interactions.approvals.values()) pending.finish(null);
      }
      if (adminsChanged || scopeChanged) {
        // Pending administrator pickers belong to the old scope/administrator
        // list: their cards are retired rather than retried against new powers.
        adminActions.cancelAll();
      }
      settings = next;
      policy = policyFor();
    },
    resetRouting(chat) {
      routingGenerations.set(chat, (routingGenerations.get(chat) ?? 0) + 1);
      selection.clearChat(chat);
      adminActions.clearChat(chat);
    },
    notify(chat, text, kind) {
      if (closed) return;
      outbox.enqueue({ chat, text, kind });
    },
  };
}
