import type { TemplateCard } from '@wecom/aibot-node-sdk';
import type { ApprovalRequest, Question, QuestionAnswerItem } from '../dsh.js';
import type { CardClosure, CardMemo, CardRow } from './card-memory.js';
import type { TurnSummary } from '../turns.js';
import type { OperableGroup, OperableSession, SessionDescription } from './directory.js';
import type { NotifyMode, WorkspaceOption } from '../../shared/protocol.js';
import { ADMIN_CARD_TTL_MS, PICKER_BUTTON_LIMIT, PICKER_LIST_LIMIT, PICKER_PAGE_SIZE, pickerPages, type AdminCardOutcome } from './admin-actions.js';
import { APPROVE_BUTTON, DENY_BUTTON, CHECKBOX_KEY, CANCEL_BUTTON, MAX_CARD_BUTTONS, MAX_CHECKBOX_OPTIONS, MAX_SELECT_OPTIONS, MAX_SELECT_QUESTIONS, OTHER_ID, PLACEHOLDER_OPTION, SETTLED_BUTTON, SUBMIT_BUTTON, adminTaskId, approvalTaskId, notifyTaskId, optionButton, questionKey, questionTaskId } from './cards.js';
import { formatFileSize, MAX_INBOUND_FILE_BYTES } from './files.js';
import {
  byteLength, displayPath, displayTitle, formatContext, formatDuration, limitBytes, oneLine, sessionCode, sessionToken, shortId,
} from './format.js';

/**
 * Message templates.
 *
 * Untrusted short strings (titles, ids, tool names) go through {@link inline},
 * which swaps Markdown/HTML metacharacters for look-alikes instead of
 * backslash escapes, so nothing renders as a link, mention or tag. Assistant
 * text keeps its Markdown but loses HTML-like tags.
 *
 * Every notice and every command reply uses the same flat shape, so one chat
 * stays scannable:
 *
 *   **🏷 标题** · 《会话》        what happened, and to which Session
 *   > 上下文 / 操作提示            one line of grey context
 *
 *   - **字段**：值                 details, one per line
 *
 *   > 引用这条消息即可回到该会话
 *
 * Enterprise WeChat renders a Markdown subset (bold, inline code and quotes);
 * tables and nested lists come out as raw text, so nothing here is tabular or
 * nested — and every line still reads correctly if the styling is dropped.
 */

const INLINE_SWAP: Record<string, string> = { '*': '＊', '_': '＿', '`': 'ˋ', '[': '［', ']': '］', '<': '‹', '>': '›', '#': '＃' };

export function inline(text: string, maxBytes = 300): string {
  return limitBytes(oneLine(text).replace(/[*_`\[\]<>#]/g, char => INLINE_SWAP[char] ?? char), maxBytes);
}

/** How long a request stays answerable, as a person says it: 45 秒, 30 分钟, 1 小时 30 分钟. */
export function validityText(ms: number | undefined): string {
  const seconds = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分钟` : `${hours} 小时`;
}

/** Card fields are plain text: no Markdown escaping, only one line and a byte budget. */
function cardText(text: string, maxBytes: number): string {
  return limitBytes(oneLine(text), maxBytes);
}

/** Keep Markdown, but drop anything that could act as a tag or mention. */
export function markdownBody(text: string, maxBytes: number): string {
  return limitBytes(text.replace(/<(?=[@a-zA-Z\/!])/g, '‹'), maxBytes);
}

/** Bold text. Only ever called with the templates' own literals. */
export function bold(text: string): string {
  return `**${text}**`;
}

/** Inline code, for ids and commands the reader may want to copy verbatim. */
export function code(text: string): string {
  return `\`${text}\``;
}

/** `**🏷 标题**` — the first line of a notice or of a long command reply. */
export function title(emoji: string, text: string): string {
  return bold(`${emoji} ${text}`);
}

/** `**标签**：值` — one labelled detail line. */
export function field(label: string, value: string): string {
  return `${bold(label)}：${value}`;
}

export function sessionLabel(title: string | null | undefined): string {
  return `《${inline(displayTitle(title), 120)}》`;
}

/** `《标题》 · session-abc123…` — a Session named and identified in one line. */
export function sessionRef(title: string | null | undefined, sessionId: string): string {
  return `${sessionLabel(title)} · ${code(shortId(sessionId))}`;
}

/**
 * Appended to every per-Session notice: quoting (reply-to) the message in
 * WeCom jumps straight to that Session — overriding whatever was selected
 * before. See {@link extractSessionPointer} in `format.ts` for the matching
 * parse: the locator code stays outside any inline-code span so the parser
 * always sees it. It is a fact on the message, never an instruction to type a
 * command (`/use` no longer exists).
 */
export function quotePointer(sessionId: string): string {
  return `> 引用（回复）这条消息，之后直接发消息即可继续这个会话（定位码 ${sessionToken(sessionId)}）。`;
}

/**
 * Footer attached to every outgoing chunk of a per-Session notice. Repeating
 * the title and the short Git-style Session code keeps each split reply
 * self-identifying, and the locator code lets any chunk be quoted to continue
 * the Session. The title is untrusted Session text and goes through {@link sessionLabel}.
 */
export function sessionNoticeFooter(sessionId: string, title?: string | null): string {
  const label = title?.trim() ? `${sessionLabel(title)} · ` : '';
  return `> ${label}会话 #${sessionCode(sessionId)} · 引用本条续聊（定位码 ${sessionToken(sessionId)}）`;
}

export const HELP_TEXT = [
  title('📖', '企业微信 · DSH 机器人'),
  '',
  '直接把消息发给我，就会进入你的专属 DSH 会话；本轮结束后，我会把结果发回这里。',
  '',
  bold('💬 常用命令'),
  '- **/status** — 当前会话的 Workspace、preset、模型、effort、上下文与运行状态',
  '- **/whoami** — 查看你的 userid、所属分组与管理员身份',
  `- **/compact** — 压缩当前会话的上下文：${code('/compact')}（群聊里需要管理员）`,
  `- **/delete** — 归档当前会话，清空它的记忆：${code('/delete')} 后再发 ${code('/delete confirm')}（群聊里需要管理员）`,
  '- **/cancel** — 停止你的会话正在运行的回合',
  '- **/notify** — 设置你在企业微信收到的通知：全部接收 / 部分接收（仅问答与审批）/ 完全不接收（单聊）',
  `- **/answer** — 回答 DSH 的提问：${code('/answer 验证码 选项序号或文字')}`,
  `- **/approve** — 允许本次工具调用：${code('/approve 验证码')}（管理员单聊，与 DSH 页面同时可用）`,
  `- **/deny** — 拒绝本次工具调用：${code('/deny 验证码')}`,
  '- **/help** — 显示这份说明',
  '',
  bold('🔗 引用定位'),
  '引用（回复）我发出的某条通知，之后的消息就会继续那条通知所属的会话；定位码写在通知末尾。',
  '',
  bold('🔒 管理员命令'),
  '只有插件配置中列出的管理员可以使用，并且只能在单聊里发送：群聊里的会话是所有人共用的，这些命令不会在群里执行。',
  '- **/new** — 新建会话：先在卡片上选择 Workspace',
  '- **/session** — 查看当前会话，并用卡片选择 Workspace 与会话进行切换',
  `- **/session 序号** — 在最近一次列表中选择；也可以发 ${code('/session 会话ID前缀')}`,
  '- **/reset** — 放弃切换，回到自己的专属会话',
].join('\n');

export function adminOnlyText(): string {
  return [
    title('🔒', '需要管理员权限'),
    '',
    '这个命令只有插件配置里列出的管理员可以使用。你的消息会进入自己的专属会话；需要清空记忆时发送 **/delete**。',
  ].join('\n');
}

/**
 * An administrator command sent from a group chat. The sender may well be an
 * administrator, and the refusal is not about rank: it is about the Session
 * being shared, so a group chat must not create one, switch it, or answer an
 * approval on everybody's behalf.
 */
export function adminPrivateOnlyText(): string {
  return [
    title('🔒', '管理员命令只能在单聊中使用'),
    '',
    '群聊里的会话是所有人共用的，这类命令会新建或切换会话、选定 Workspace，或替所有人审批工具调用，所以不在这里执行。',
    '请在与机器人的单聊里发送这条命令。',
  ].join('\n');
}

/**
 * A member asking a group chat to compact or archive its Session.
 *
 * This is not the same refusal as {@link adminOnlyText}: the problem is not the
 * sender's rank but the Session itself, which everybody in the group shares.
 * The reply therefore names the real obstacle and points at the private chat,
 * where the person's own Session — the one they probably meant — lives.
 */
export function groupSessionRefusalText(command: string): string {
  const deleting = command === 'delete';
  const action = deleting ? '归档' : '压缩';
  return [
    title('🔒', `群聊的会话记录只有管理员可以${action}`),
    '',
    `这个群聊里的会话记录是所有人共用的，只有插件配置里列出的管理员才有权限${action}它。`,
    `> 如果你想${deleting ? '清空' : action}的是自己的专属会话，请在与机器人的单聊里发送 ${code(`/${command}`)}。`,
  ].join('\n');
}

/** A sender that is in no group: the Bot answers instead of staying silent. */
export function unauthorizedText(): string {
  return [
    title('🔒', '用户未授权'),
    '',
    '请联系管理员把你加入分组后再试。',
  ].join('\n');
}

/** An administrator's role never silently creates a group membership. */
export function adminUnassignedText(): string {
  return [
    title('ℹ️', '尚未加入分组或选择会话'),
    '> 管理员权限不会自动把你加入默认分组。',
    `请先发送 ${code('/new')} 新建会话，或发送 ${code('/session')} 查看并选择会话；也可以在插件主页把自己加入指定分组。`,
  ].join('\n');
}

export function questionAccessRefusalText(): string {
  return [
    title('🔒', '该提问不属于你当前可操作的会话'),
    '> 分组或会话可能已经变更，请在 DSH 页面处理原会话的提问。',
  ].join('\n');
}

/** A concurrent membership edit must not submit the message to the old Session. */
export function routingChangedText(): string {
  return [
    title('↩️', '分组或会话已变更'),
    '> 本条消息未提交，请重新发送；后续消息会按最新分组与会话设置处理。',
  ].join('\n');
}

/** Sent once, when the page authorizes a principal into its first group. */
export function authorizedNotice(groupName: string): string {
  return [
    title('✅', '管理员已授权，可以开始使用了'),
    '',
    `你已经被加入「${inline(groupName, 60)}」，直接发消息即可。`,
    `> 回复 ${code('/help')} 可以获取更多信息。`,
  ].join('\n');
}

/** Sent when an operator moves an existing principal to another group. */
export function groupAssignedNotice(groupName: string): string {
  return [
    title('🔀', '你已被调整到新的分组'),
    '',
    `你现在属于「${inline(groupName, 60)}」。`,
    '> 之前分组的会话绑定已解除；若你曾在目标分组拥有仍可用的历史会话，将恢复那个会话，否则下一条消息按目标分组的 Workspace、模型与预设新建会话。',
    '- **历史记录**：各分组的旧会话分别保留，不会迁移到其它分组。',
  ].join('\n');
}

/**
 * Sent once, when an operator adds a user to the administrator list.
 *
 * The notice names what changed and the boundary that surprises people most:
 * administrator commands still have to come from a private chat.
 */
export function adminGrantedNotice(): string {
  return [
    title('🔑', '你已被设为管理员'),
    '',
    '> 管理员命令现在可以使用；工具调用审批通知也会发到你的单聊。',
    '管理员权限不会自动把你加入任何分组；未选择会话时，请先新建或选择一个会话。',
    '',
    `- ${field('命令', `${code('/new')} 新建会话，${code('/session')} 查看并切换会话`)}`,
    '- **注意**：管理员命令只能在单聊里发送。',
    `> 回复 ${code('/help')} 查看完整说明。`,
  ].join('\n');
}

/**
 * The text form of an administrator's Workspace picker: the fallback when the
 * card cannot be sent, and the source of the numbers `/new 序号` and
 * `/session 序号` use. The card already carries every choice, so this is never
 * sent alongside it.
 */
export function workspacePickerText(
  purpose: 'new' | 'session',
  workspaces: readonly WorkspaceOption[],
  selected: string,
): string {
  const header = purpose === 'new'
    ? `${title('🆕', '新建会话')} · 选择 Workspace`
    : `${title('🗂', '切换会话')} · 选择 Workspace`;
  if (!workspaces.length) {
    return [
      header,
      '',
      '通知范围没有覆盖任何 Workspace。请让操作者在插件主页的「管理员 → 通知范围」里勾选至少一个 Workspace。',
    ].join('\n');
  }
  const shown = workspaces.slice(0, PICKER_LIST_LIMIT);
  const mark = (workspace: WorkspaceOption): string => {
    if (!selected || workspace.path !== selected) return '';
    return purpose === 'new' ? '（上次使用）' : '（当前）';
  };
  const rows = shown.map((workspace, index) =>
    `${index + 1}. ${inline(workspace.title, 60)} — ${inline(displayPath(workspace.path), 120)}${mark(workspace)}`);
  const hidden = workspaces.length - shown.length;
  return [
    `${header} · 共 ${workspaces.length} 个`,
    '',
    ...rows,
    ...(hidden ? ['', `… 另有 ${hidden} 个未显示`] : []),
    '',
    purpose === 'new'
      ? `发送 ${code('/new 序号')} 选择；选择后立即在该 Workspace 新建会话并切换。`
      : `发送 ${code('/session 序号')} 选择；选择后查看该 Workspace 的会话。`,
    `> 选择 ${validityText(ADMIN_CARD_TTL_MS)}内有效。`,
  ].join('\n');
}

/** `/delete` first reply: what is about to be lost, and how to confirm. */
export function deleteWarningText(sessionTitle: string | null, sessionId: string): string {
  return [
    `${title('🗑', '归档会话会清空它的记忆')} · ${sessionLabel(sessionTitle)}`,
    '',
    `确认后将归档 ${code(shortId(sessionId))}：这个会话不再被继续，历史不会再进入任何请求，下一条消息会在新会话里开始。`,
    '',
    `再发送一次 ${code('/delete confirm')} 确认；其它消息不会执行这个操作。`,
  ].join('\n');
}

export function deletedText(): string {
  return [
    title('🗑', '会话已归档'),
    '',
    '它的上下文记忆不会再被使用；下一条消息会按当前分组的 Workspace、模型与 preset 新建一个会话。',
  ].join('\n');
}

export function compactedText(items: number, tokens: number): string {
  return [
    title('🧹', '上下文已压缩'),
    '',
    `- ${field('合并', `${items} 条历史`)}`,
    `- ${field('释放', `约 ${tokens} tokens`)}`,
  ].join('\n');
}

export function nothingToCompactText(): string {
  return `${title('🧹', '没有可压缩的历史')} · 这个会话还很短，暂时不需要压缩。`;
}

export function newSessionText(workspaceTitle: string, sessionId: string): string {
  return [
    title('🆕', '已创建并切换到新会话'),
    '',
    `- ${field('Workspace', inline(workspaceTitle, 120))}`,
    `- ${field('会话', code(shortId(sessionId)))}`,
    '',
    '直接发消息即可开始；发送 /reset 可以回到自己的专属会话。',
  ].join('\n');
}

export function sessionSwitchedText(sessionTitle: string | null, workspace: string, sessionId: string): string {
  return [
    title('🔄', `已切换到${sessionLabel(sessionTitle)}`),
    '',
    `- ${field('Workspace', inline(workspace, 120))}`,
    `- ${field('会话 ID', code(shortId(sessionId)))}`,
    '',
    '现在直接发送消息即可继续该会话；发送 /reset 可以回到自己的专属会话。',
  ].join('\n');
}

/**
 * The one-line history of the current Session: the text fallback of the
 * `/session` picker. On the card itself only {@link pickerSummaryText} fits.
 */
export function currentSessionText(info: SessionDescription | undefined, sessionId: string | undefined): string {
  if (!sessionId) {
    return [
      `${title('🧭', '当前会话')} · 尚未选择`,
      `> 发送 ${code('/new')} 新建，或从下面的列表里选择一个会话。`,
    ].join('\n');
  }
  const meta = [
    info?.workspace ? `Workspace ${inline(info.workspace, 120)}` : '',
    info?.model ? `模型 ${code(`${info.model.provider}/${info.model.model}`)}` : '',
    info?.context ? `上下文 ${formatContext(info.context.used, info.context.window)}` : '',
    info?.running === undefined ? '' : info.running ? '运行中' : '空闲',
  ].filter(Boolean).join(' · ');
  return [
    `${title('🧭', '当前会话')} · ${sessionRef(info?.title, sessionId)}`,
    ...(meta ? [`> ${meta}`] : []),
  ].join('\n');
}

/**
 * The current Session as one line small enough for a card subtitle: title,
 * model and state. The card carries the choices; this is the context they are
 * asked in, not the full picture (`/status` still owns that).
 */
export function pickerSummaryText(info: SessionDescription | undefined, sessionId: string | undefined): string {
  if (!sessionId) return '当前：尚未选择会话';
  const meta = [
    info?.model ? `${info.model.provider}/${info.model.model}` : '',
    info?.running === undefined ? '' : info.running ? '运行中' : '空闲',
  ].filter(Boolean).join(' · ');
  return `当前：${displayTitle(info?.title)}${meta ? ` · ${meta}` : ''}`;
}

/** A retired command is still understood, but only to point at its replacement. */
export function retiredCommandText(): string {
  return [
    title('ℹ️', '命令已更新'),
    '> Workspace 与会话的选择合并到了卡片里。',
    `- ${field('新建会话', `${code('/new')} 先选择 Workspace`)}`,
    `- ${field('切换会话', `${code('/session')} 先选择 Workspace，再选择会话`)}`,
  ].join('\n');
}

/** A tap that could not be turned into one choice: say what is missing. */
export function adminSelectionHintText(kind: 'none' | 'many' | 'unreadable'): string {
  if (kind === 'none') return [title('⚠️', '还没有选择'), '> 选一项后再点「提交」。'].join('\n');
  if (kind === 'many') return [title('⚠️', '只能选择一个'), '> 取消多余的勾选后再点「提交」。'].join('\n');
  return [
    title('⚠️', '没能读取卡片上的选择'),
    `> 请再点一次；也可以重新发送 ${code('/new')} 或 ${code('/session')}。`,
  ].join('\n');
}

/**
 * The numbered Session list behind one administrator's `/session` cards.
 *
 * Returns the rows actually shown, in the same order as the numbers, so the
 * picker cards can use the same indexes. At most `limit` Sessions are listed;
 * the rest are only counted. Group headers appear when the list is not
 * filtered to one Workspace.
 */
export function sessionPickerText(
  groups: readonly OperableGroup[],
  currentId: string | undefined,
  options: { readonly limit?: number; readonly workspaceTitle?: string } = {},
): { text: string; sessions: OperableSession[]; total: number } {
  const limit = options.limit ?? PICKER_LIST_LIMIT;
  const workspaceTitle = options.workspaceTitle;
  const shown: OperableSession[] = [];
  const blocks: string[] = [];
  let total = 0;
  for (const group of groups) {
    const rows: string[] = [];
    for (const session of group.sessions) {
      total++;
      if (shown.length >= limit) continue;
      shown.push(session);
      const marks = [session.running ? '运行中' : '', session.sessionId === currentId ? '当前' : ''].filter(Boolean);
      rows.push(`${shown.length}. ${inline(displayTitle(session.title), 60)} · ${shortId(session.sessionId)}${marks.length ? `（${marks.join(' · ')}）` : ''}`);
    }
    if (rows.length) blocks.push([bold(`📁 ${inline(group.title, 60)}`), ...rows].join('\n'));
  }
  const header = `${title('🗂', '可切换的会话')}${workspaceTitle ? ` · Workspace ${inline(workspaceTitle, 60)}` : ''}`;
  if (!shown.length) {
    return {
      text: [
        `${header} · 共 0 个`,
        '',
        workspaceTitle
          ? '这个 Workspace 里还没有可切换的会话。发送 /new 可以在 Workspace 里新建一个。'
          : '没有找到可切换的会话。发送 /new 新建一个，或检查管理员的 Workspace 范围。',
      ].join('\n'),
      sessions: shown,
      total,
    };
  }
  const hidden = total - shown.length;
  return {
    text: [
      `${header} · 共 ${total} 个`,
      '',
      blocks.join('\n\n'),
      ...(hidden ? ['', `… 另有 ${hidden} 个未显示`] : []),
      '',
      `发送 ${code('/session 序号')} 切换，或 ${code('/session 会话ID前缀')}。`,
      `> 选择 ${validityText(ADMIN_CARD_TTL_MS)}内有效；发送 ${code('/reset')} 回到自己的专属会话。`,
    ].join('\n'),
    sessions: shown,
    total,
  };
}

/** `第 1/2 组 · ` when one list needs several cards, otherwise empty. */
function pickerPageLabel(offset: number, total: number): string {
  const pages = pickerPages(total).length;
  if (pages <= 1) return '';
  return `第 ${Math.floor(offset / PICKER_PAGE_SIZE) + 1}/${pages} 组 · `;
}

/** A button label: the number plus a short title, or just the number when the title is long. */
function shortOptionText(title: string | null | undefined, number: number): string {
  const text = displayTitle(title);
  return [...text].length <= 6 ? `${number}. ${text}` : `选项 ${number}`;
}

function sessionMarks(session: OperableSession, currentId: string | undefined): string {
  return [session.running ? '运行中' : '', session.sessionId === currentId ? '当前' : ''].filter(Boolean).join(' · ');
}

/**
 * One page of an administrator's Workspace picker.
 *
 * Up to five choices are buttons (plus 取消); more become a single-select
 * checkbox whose submit button reports the chosen index. Option ids are the
 * option's 0-based *global* position, so a page and the typed fallback agree
 * without translating offsets. The card is the whole answer — the numbers on
 * it are the same ones `/new 序号` and `/session 序号` take.
 */
export function workspacePickerCard(
  workspaces: readonly WorkspaceOption[],
  page: { readonly nonce: string; readonly offset: number; readonly total: number },
  purpose: 'new' | 'session',
  options: { readonly summary?: string; readonly selectedPath?: string } = {},
): TemplateCard | undefined {
  const button = page.total <= PICKER_BUTTON_LIMIT;
  const size = button ? page.total : PICKER_PAGE_SIZE;
  const items = workspaces.slice(page.offset, page.offset + size);
  if (!items.length) return undefined;
  const mark = (workspace: WorkspaceOption): string =>
    options.selectedPath && workspace.path === options.selectedPath ? (purpose === 'new' ? '（上次使用）' : '（当前）') : '';
  const summary = options.summary ? cardText(options.summary, 96) : '';
  const desc = cardText(
    [pickerPageLabel(page.offset, page.total), ...(summary ? [summary] : []), `共 ${page.total} 个`, `${validityText(ADMIN_CARD_TTL_MS)}内有效`].join(' · '),
    90,
  );
  if (button) {
    return {
      card_type: 'button_interaction',
      main_title: { title: '🗂 选择 Workspace', desc },
      sub_title_text: summary || (purpose === 'new' ? '选择后立即在新会话中开始' : '选择后查看其中的会话'),
      horizontal_content_list: items.map((workspace, index) => ({
        keyname: `选项${page.offset + index + 1}`,
        value: cardText(`${workspace.title}${mark(workspace)} — ${displayPath(workspace.path)}`, 78),
      })),
      button_list: [
        ...items.map((workspace, index) => ({
          text: shortOptionText(workspace.title, page.offset + index + 1),
          key: optionButton(page.offset + index),
          style: 1,
        })),
        { text: '取消', key: CANCEL_BUTTON, style: 4 },
      ],
      task_id: adminTaskId(page.nonce),
    };
  }
  return {
    card_type: 'vote_interaction',
    main_title: { title: '🗂 选择 Workspace', desc },
    checkbox: {
      question_key: CHECKBOX_KEY,
      mode: 0,
      option_list: items.map((workspace, index) => ({
        id: optionButton(page.offset + index),
        text: cardText(`${page.offset + index + 1}. ${workspace.title}${mark(workspace)}`, 60),
      })),
    },
    submit_button: { text: '选择', key: SUBMIT_BUTTON },
    task_id: adminTaskId(page.nonce),
  };
}

/** One page of an administrator's Session picker; same shape as the Workspace one. */
export function sessionPickerCard(
  sessions: readonly OperableSession[],
  page: { readonly nonce: string; readonly offset: number; readonly total: number },
  currentId: string | undefined,
  options: { readonly summary?: string } = {},
): TemplateCard | undefined {
  const button = page.total <= PICKER_BUTTON_LIMIT;
  const size = button ? page.total : PICKER_PAGE_SIZE;
  const items = sessions.slice(page.offset, page.offset + size);
  if (!items.length) return undefined;
  const summary = options.summary ? cardText(options.summary, 96) : '';
  const desc = cardText(
    [pickerPageLabel(page.offset, page.total), ...(summary ? [summary] : []), `共 ${page.total} 个`, `${validityText(ADMIN_CARD_TTL_MS)}内有效`].join(' · '),
    90,
  );
  if (button) {
    return {
      card_type: 'button_interaction',
      main_title: { title: '🗂 选择会话', desc },
      sub_title_text: summary || '选择后立即切换；运行中的会话也可以切换',
      horizontal_content_list: items.map((session, index) => {
        const marks = sessionMarks(session, currentId);
        return {
          keyname: `选项${page.offset + index + 1}`,
          value: cardText(`${displayTitle(session.title)}${marks ? `（${marks}）` : ''}`, 78),
        };
      }),
      button_list: [
        ...items.map((session, index) => ({
          text: shortOptionText(session.title, page.offset + index + 1),
          key: optionButton(page.offset + index),
          style: 1,
        })),
        { text: '取消', key: CANCEL_BUTTON, style: 4 },
      ],
      task_id: adminTaskId(page.nonce),
    };
  }
  return {
    card_type: 'vote_interaction',
    main_title: { title: '🗂 选择会话', desc },
    checkbox: {
      question_key: CHECKBOX_KEY,
      mode: 0,
      option_list: items.map((session, index) => {
        const marks = sessionMarks(session, currentId);
        return {
          id: optionButton(page.offset + index),
          text: cardText(`${page.offset + index + 1}. ${displayTitle(session.title)}${marks ? `（${marks}）` : ''}`, 60),
        };
      }),
    },
    submit_button: { text: '切换', key: SUBMIT_BUTTON },
    task_id: adminTaskId(page.nonce),
  };
}

export function turnCompleteNotice(summary: TurnSummary, info: { readonly title: string | null; readonly workspace?: string }): string {
  const meta = [
    info.workspace ? `Workspace ${inline(info.workspace, 120)}` : '',
    summary.durationMs !== undefined ? `用时 ${formatDuration(summary.durationMs)}` : '',
    summary.steps ? `${summary.steps} 步` : '',
  ].filter(Boolean).join(' · ');
  if (summary.reason === 'error') return sessionErrorNotice(summary.sessionId, info.title, info.workspace, summary.failure);
  const header = summary.reason === 'completed'
    ? `${title('✅', 'DSH 本轮完成')} · ${sessionLabel(info.title)}`
    : `${title('⚠️', `DSH 本轮结束（${inline(summary.reason, 40)}）`)} · ${sessionLabel(info.title)}`;
  const body = summary.assistantText
    ? markdownBody(summary.assistantText, Infinity)
    : '本轮没有可展示的文本回复。';
  return [
    header,
    ...(meta ? [`> ${meta}`] : []),
    '',
    body,
    '',
    quotePointer(summary.sessionId),
  ].join('\n');
}

/**
 * One assistant reply re-sent on request from the DSH page's share action.
 * It carries the same body, session label and locator as a turn notice, so the
 * reader can keep reading it in WeCom or forward it there.
 */
export function sharedReplyNotice(
  sessionId: string, sessionTitle: string | null, workspace: string | undefined, text: string, quote = true,
): string {
  return [
    `${title('📤', 'DSH 回复分享')} · ${sessionLabel(sessionTitle)}`,
    ...(workspace ? [`> Workspace ${inline(workspace, 120)}`] : []),
    '',
    markdownBody(text, Infinity),
    ...(quote ? ['', quotePointer(sessionId)] : []),
  ].join('\n');
}

export function sessionErrorNotice(sessionId: string, sessionTitle: string | null, workspace?: string, failure?: { readonly code?: string; readonly status?: number }): string {
  return [
    `${title('❌', 'DSH 会话因错误终止')} · ${sessionLabel(sessionTitle)}`,
    '> 本轮已停止，请到 DSH 页面查看错误详情；原始错误内容不会外发。',
    ...(workspace ? [`- ${field('Workspace', inline(workspace, 120))}`] : []),
    ...(failure?.code ? [`- ${field('错误代码', inline(failure.code, 64))}`] : []),
    ...(failure?.status ? [`- ${field('HTTP 状态', String(failure.status))}`] : []),
    '', quotePointer(sessionId),
  ].join('\n');
}

export function interactionIgnoredText(): string {
  return [title('ℹ️', '该请求已处理或已结束'), '> 本次操作已忽略，不会覆盖先前的回答或审批；如需新操作，请查看最新请求。'].join('\n');
}

export function interactionSubmittedText(kind: 'question' | 'approval'): string {
  return [title('📨', kind === 'question' ? '答案已提交' : '审批结果已提交'), '> DSH 页面与企业微信同时可操作，以先处理的结果为准；提交回执不代表本入口一定先完成。'].join('\n');
}

/** The questions with their options, in full — the one part no card can always carry. */
function questionBlocks(questions: readonly Question[], numbered = false): string {
  const single = questions.length === 1;
  return questions.map((question, index) => {
    const options = (question.options ?? []).map((option, n) =>
      `   ${n + 1}. ${inline(option.label, 200)}${option.description ? ` — ${inline(option.description, 300)}` : ''}`);
    // A question is told apart by its id when there are several: the reply names it.
    // On a card the questions are told apart by number (the dropdowns are numbered
    // too); in a typed reply by the id the reply must name.
    const head = single ? '' : numbered ? `**问题 ${index + 1}**：` : `${code(inline(question.id, 60))} `;
    return [`${head}${inline(question.question, 600)}${question.multiSelect ? '（可多选）' : ''}`, ...options].join('\n');
  }).join('\n\n');
}

export function questionNotice(sessionId: string, sessionTitle: string | null, questions: readonly Question[], nonce: string, timeoutMs: number): string {
  const single = questions.length === 1;
  const first = questions[0];
  const hasOptions = questions.some(question => (question.options ?? []).length > 0);
  const example = single
    ? `/answer ${nonce} ${first?.multiSelect ? '1,3' : hasOptions ? '1' : '你的答案'}`
    : `/answer ${nonce} ${inline(questions[0]?.id ?? '题目ID', 60)} ${(questions[0]?.options ?? []).length ? '1' : '你的答案'}`;
  const how = single
    ? `回复 ${code(example)}${hasOptions ? '，填选项序号，也可以直接写你自己的答案' : ''}${first?.multiSelect ? '；多选用逗号隔开' : ''}`
    : `每题回复一次 ${code(example)}，题目 ID 见各题开头；全部答完才会提交`;
  return [
    `${title('❓', 'DSH 等待你的回答')} · ${sessionLabel(sessionTitle)}`,
    '',
    questionBlocks(questions),
    '',
    `> ${how}。`,
    `> DSH 页面也可同时回答，以先处理的结果为准；${validityText(timeoutMs)}内有效，请求结束会提前失效。`,
    quotePointer(sessionId),
  ].join('\n');
}

/**
 * The full text of a question whose card cannot hold it. A checkbox or dropdown
 * card shows about 300 bytes and no option descriptions, so it is sent after
 * this message and only carries the controls.
 */
export function questionBodyNotice(sessionTitle: string | null, questions: readonly Question[]): string {
  const several = questions.length > 1;
  return [
    `${title('❓', 'DSH 等待你的回答')} · ${sessionLabel(sessionTitle)}`,
    '',
    questionBlocks(questions, true),
    '',
    `> 请在下面的卡片上作答${several ? '，每题选一项后点「提交」' : ''}；想自己写答案，选「✏️ 自己回答」。`,
  ].join('\n');
}

/**
 * One option as a row value. WeCom shows two lines (about 26 characters) and
 * clips the rest, so the option's own name always comes first and complete; the
 * description is added only when it still fits, never as a clipped half sentence.
 */
const ROW_BYTES = 78;
function optionRow(option: { readonly label: string; readonly description?: string }): string {
  const label = cardText(option.label, ROW_BYTES);
  const full = option.description ? `${label} — ${oneLine(option.description)}` : label;
  return byteLength(full) <= ROW_BYTES ? full : label;
}

/**
 * Which card, if any, can carry these questions: one question only, with
 * buttons when a tap can answer it (single choice, six options at most), and
 * a checkbox list with a submit button when it takes several answers or has too
 * many options for buttons. Free text cannot be typed into a card.
 */
export function questionCardKind(questions: readonly Question[]): 'buttons' | 'checkbox' | 'dropdowns' | undefined {
  const count = (question: Question | undefined) => question?.options?.length ?? 0;
  // Several questions fit one card only as dropdowns: each single choice with a
  // list short enough for one. A free-text or multi-select one cannot be on it.
  if (questions.length > 1) {
    return questions.length <= MAX_SELECT_QUESTIONS
      && questions.every(question => !question.multiSelect && count(question) >= 1 && count(question) <= MAX_SELECT_OPTIONS)
      ? 'dropdowns' : undefined;
  }
  const [only] = questions;
  if (count(only) < 1 || count(only) > MAX_CHECKBOX_OPTIONS - 1) return undefined;
  return !only!.multiSelect && count(only) <= MAX_CARD_BUTTONS - 1 ? 'buttons' : 'checkbox';
}

/**
 * A single-choice question as a card with one button per option.
 *
 * Button text is short (WeCom suggests 10 characters), so a long option is
 * labelled 「选项 n」 and the full numbered list sits in rows below the question —
 * the same numbers the typed `/answer` reply uses. Free text cannot be typed
 * into a card, so the verification code stays in the subtitle for `/answer`.
 */
export function questionCard(sessionTitle: string | null, asked: Question | readonly Question[], nonce: string, timeoutMs: number): TemplateCard {
  const questions = Array.isArray(asked) ? asked as readonly Question[] : [asked as Question];
  const [question] = questions;
  if (questions.length > 1) return questionDropdownCard(sessionTitle, questions, nonce, timeoutMs);
  const options = question!.options ?? [];
  if (!question!.multiSelect && options.length <= MAX_CARD_BUTTONS - 1) return questionButtonCard(sessionTitle, question!, nonce, timeoutMs);
  return questionCheckboxCard(sessionTitle, question!, nonce, timeoutMs);
}

/** Several single-choice questions: one dropdown each and a single 「提交」. */
function questionDropdownCard(sessionTitle: string | null, questions: readonly Question[], nonce: string, timeoutMs: number): TemplateCard {
  return {
    card_type: 'multiple_interaction',
    main_title: { title: '❓ DSH 等待你的回答', desc: describeQuestions(questions, sessionTitle, nonce, timeoutMs, '每题选一项', `自己写答案：选「✏️ 自己回答」，或 /answer ${nonce} 题号 答案`) },
    select_list: questions.map((question, n) => ({
      question_key: questionKey(n),
      // The full text is in the description; the dropdown's own label repeats its start.
      title: `${n + 1}. ${cardText(question.question, 90)}`,
      selected_id: PLACEHOLDER_OPTION,
      option_list: [
        { id: PLACEHOLDER_OPTION, text: '请选择' },
        ...(question.options ?? []).map((option, i) => ({ id: optionButton(i), text: cardText(`${i + 1}. ${option.label}`, 60) })),
        { id: OTHER_ID, text: '✏️ 自己回答' },
      ],
    })),
    submit_button: { text: '提交', key: SUBMIT_BUTTON },
    task_id: questionTaskId(nonce),
  };
}

/**
 * Asks for a typed answer after 「自己回答」. With several questions it names the
 * one being asked and how many are still to come.
 */
export function typeAnswerPrompt(question?: number, remaining = 1): string {
  const which = question === undefined ? '你的答案' : `问题 ${question} 的答案`;
  return [
    title('✏️', `请直接回复${which}`),
    `> 你发的下一条消息会作为答案提交给 DSH，不会当作新的提问${remaining > 1 ? `；还有 ${remaining - 1} 题要自己回答，会依次问你` : ''}；也可以回到卡片上选一个选项。`,
  ].join('\n');
}

/**
 * The text a card without a subtitle can carry: the questions in the main
 * title's description (WeCom wraps it), then the Session, how long it is
 * answerable and the code for a typed reply. Checkbox and dropdown cards show
 * nothing but title, description and their controls — a subtitle or row list on
 * them is silently dropped, which left the question unreadable.
 *
 * The description is cut off at roughly 300 bytes with nothing to say so (a
 * trailing hint went missing at 353), so the whole text is budgeted to
 * {@link DESCRIPTION_BYTES}: what must be seen goes first, and the questions get
 * what is left, shared out fairly.
 */
const DESCRIPTION_BYTES = 290;
function describeQuestions(questions: readonly Question[], sessionTitle: string | null, nonce: string, timeoutMs: number, hint?: string, extra?: string): string {
  const meta = [hint, `会话：${cardText(displayTitle(sessionTitle), 24)}`, `${validityText(timeoutMs)}内有效`, `验证码 ${nonce}`].filter(Boolean).join(' · ');
  const tail = [meta, extra].filter(Boolean).join('\n');
  const lines = questions.length;
  // Newlines between the questions and before the tail, and the numbering prefix.
  const room = Math.max(DESCRIPTION_BYTES - byteLength(tail) - lines, 24 * lines);
  const budget = Math.max(24, Math.floor(room / lines) - (lines > 1 ? 4 : 0));
  const asked = lines === 1
    ? cardText(questions[0]!.question, budget)
    : questions.map((question, n) => `${n + 1}. ${cardText(question.question, budget)}`).join('\n');
  return `${asked}\n${tail}`;
}

/** Ticking boxes then 「提交」: the options of one question, several answers allowed. */
function questionCheckboxCard(sessionTitle: string | null, question: Question, nonce: string, timeoutMs: number): TemplateCard {
  const options = question.options ?? [];
  const several = question.multiSelect === true;
  return {
    card_type: 'vote_interaction',
    main_title: { title: '❓ DSH 等待你的回答', desc: describeQuestions([question], sessionTitle, nonce, timeoutMs, several ? '可多选' : '单选') },
    checkbox: {
      question_key: CHECKBOX_KEY,
      mode: several ? 1 : 0,
      option_list: [
        ...options.map((option, n) => ({ id: optionButton(n), text: cardText(`${n + 1}. ${option.label}`, 60) })),
        { id: OTHER_ID, text: several ? '✏️ 其他（自己回答）' : '✏️ 自己回答' },
      ],
    },
    submit_button: { text: '提交', key: SUBMIT_BUTTON },
    task_id: questionTaskId(nonce),
  };
}

function questionButtonCard(sessionTitle: string | null, question: Question, nonce: string, timeoutMs: number): TemplateCard {
  const options = question.options ?? [];
  const short = (label: string): boolean => [...label].length <= 8;
  // The buttons already say everything when every option is short and bare.
  // Otherwise each option gets a row of its own: the quote area would be cut
  // after two lines, a row list is not. WeCom allows six rows, so options come
  // first and the Session name only takes what is left.
  const rows = options.some(option => !short(option.label) || option.description)
    ? options.map((option, n) => ({
      keyname: `选项${n + 1}`,
      value: optionRow(option),
    }))
    : [];
  if (rows.length < MAX_CARD_BUTTONS) rows.push({ keyname: '会话', value: cardText(displayTitle(sessionTitle), 78) });
  return {
    card_type: 'button_interaction',
    main_title: { title: '❓ DSH 等待你的回答', desc: `${validityText(timeoutMs)}内有效 · 验证码 ${nonce}` },
    sub_title_text: cardText(question.question, 330),
    horizontal_content_list: rows,
    button_list: options.map((option, n) => ({
      text: short(option.label) ? cardText(option.label, 30) : `选项 ${n + 1}`,
      key: optionButton(n), style: 1,
    })).concat([{ text: '✏️ 自己回答', key: OTHER_ID, style: 2 }]),
    task_id: questionTaskId(nonce),
  };
}

export function reviewNotice(sessionId: string, sessionTitle: string | null): string {
  return [
    `${title('👀', 'DSH 等待审阅')} · ${sessionLabel(sessionTitle)}`,
    '> 这是计划审阅或含详细内容的提问，请到 DSH 页面查看并处理；企业微信不能代为确认。',
    quotePointer(sessionId),
  ].join('\n');
}

export function approvalNotice(sessionId: string, sessionTitle: string | null, request: ApprovalRequest, nonce?: string, timeoutMs?: number): string {
  const reason = request.displayReason?.zh ?? request.displayReason?.en ?? request.reason ?? '';
  const lines = [
    `${title('🔐', 'DSH 权限请求')} · ${sessionLabel(sessionTitle)}`,
    '',
    `- ${field('工具', code(inline(request.toolName, 120)))}`,
    ...(reason ? [`- ${field('原因', inline(reason, 600))}`] : []),
  ];
  lines.push('');
  lines.push(nonce
    ? `回复 /approve ${nonce} 允许本次调用，或 /deny ${nonce} 拒绝；DSH 页面同时可审批，以先处理的结果为准。验证码最长有效 ${validityText(timeoutMs)}，请求结束会提前失效。`
    : '请到 DSH 页面审批。');
  lines.push('', quotePointer(sessionId));
  return lines.join('\n');
}

/**
 * What the person whose Session is blocked hears: they cannot approve (only
 * scoped administrators can), but they should see what is being asked and that
 * somebody else has been asked. No `/session` pointer — it is an administrator command.
 */
export function approvalWaitingNotice(sessionTitle: string | null, request: ApprovalRequest): string {
  const reason = request.displayReason?.zh ?? request.displayReason?.en ?? request.reason ?? '';
  return [
    `${title('⏳', 'DSH 需要权限，正在等待管理员审批')} · ${sessionLabel(sessionTitle)}`,
    '',
    `- ${field('工具', code(inline(request.toolName, 120)))}`,
    ...(reason ? [`- ${field('原因', inline(reason, 600))}`] : []),
    '',
    '你没有审批权限，已通知管理员；批准后会话会自动继续，无需重复发送。',
  ].join('\n');
}

/**
 * Where a tap on the card body (not a button) leads.
 *
 * WeCom validates `card_action` when a card is *replaced*: without it the
 * update fails with 42045 “card_action Missing or Invalid” and the settled
 * request would keep live buttons on the phone. A card whose only real
 * controls are its buttons therefore points its body at the WeCom workbench.
 */
const CARD_ACTION = { type: 1 as const, url: 'https://work.weixin.qq.com/' };

/**
 * A plain informational card shown when a file arrives. It names the file,
 * states the upload limit and repeats only the static-check risks; it never
 * pretends to be an antivirus result. The file has already been staged for
 * the Session when this is sent.
 */
export function fileNoticeCard(name: string, bytes: number, risks: readonly string[]): TemplateCard {
  const risky = risks.length > 0;
  const limitMb = Math.round(MAX_INBOUND_FILE_BYTES / 1024 / 1024);
  const summary = risky
    ? `发现风险：${risks.slice(0, 2).join('；')}${risks.length > 2 ? ` 等 ${risks.length} 项` : ''}`
    : '未发现明显风险，但仍请确认来源可信。';
  return {
    card_type: 'text_notice',
    card_action: CARD_ACTION,
    main_title: {
      title: risky ? '⚠️ 收到文件（有风险提示）' : '📎 收到文件',
      desc: cardText(
        risky
          ? '已提交给 DSH；请先确认来源，不要让 AI 或本机执行文件。'
          : '已提交给 DSH；AI 只读取内容，不会执行文件。',
        96,
      ),
    },
    sub_title_text: cardText(summary, 300),
    horizontal_content_list: [
      { keyname: '文件', value: cardText(name, 72) },
      { keyname: '大小', value: formatFileSize(bytes) },
      { keyname: '上传限制', value: `仅单聊 · 单文件不超过 ${limitMb} MB` },
      { keyname: '安全检查', value: '仅做简单静态检查，不能保证绝对安全' },
    ],
  };
}

/** The upload card's counterpart when the file was refused or could not be staged. */
export function fileRejectedCard(error: string, name?: string, bytes?: number): TemplateCard {
  const limitMb = Math.round(MAX_INBOUND_FILE_BYTES / 1024 / 1024);
  return {
    card_type: 'text_notice',
    card_action: CARD_ACTION,
    main_title: { title: '⚠️ 无法提交文件', desc: cardText(error, 120) },
    sub_title_text: '文件没有提交给 AI；请按下面的限制处理后重试。',
    horizontal_content_list: [
      ...(name ? [{ keyname: '文件', value: cardText(name, 72) }] : []),
      ...(typeof bytes === 'number' ? [{ keyname: '大小', value: formatFileSize(bytes) }] : []),
      { keyname: '上传限制', value: `仅单聊 · 单文件不超过 ${limitMb} MB` },
      { keyname: '安全提示', value: '程序不会执行文件，请只上传可信来源的内容' },
    ],
  };
}

/**
 * The approval as a card with 「批准 / 拒绝」 buttons.
 *
 * The nonce travels in `task_id`, so a click resolves exactly the request that
 * was announced; the text form (`/approve <nonce>`) stays in the description
 * and in {@link approvalNotice} for keyboards and clients that drop cards.
 */
/** What an approval says: the ask (a short fact), the why (the sentence decided on), and the Session. */
function approvalParts(sessionTitle: string | null, request: ApprovalRequest): { readonly why: string; readonly rows: CardRow[] } {
  const reason = oneLine(request.displayReason?.zh ?? request.displayReason?.en ?? request.reason ?? '');
  // DSH words the reason as 「<what is asked>：<why>」. The ask is a short fact
  // for the list below; the why is the sentence the administrator decides on.
  const split = reason.match(/^([^：:]{1,60})[：:]\s*(.+)$/);
  const ask = split ? split[1]!.trim() : '';
  return {
    why: split ? split[2]!.trim() : reason,
    rows: [
      ...(ask ? [{ keyname: '权限', value: cardText(ask, 78) }] : []),
      { keyname: '会话', value: cardText(displayTitle(sessionTitle), 78) },
    ],
  };
}

export function approvalCard(sessionTitle: string | null, request: ApprovalRequest, nonce: string, timeoutMs?: number): TemplateCard {
  const { why, rows } = approvalParts(sessionTitle, request);
  return {
    card_type: 'button_interaction',
    main_title: { title: `🔐 权限请求 · ${cardText(request.toolName, 48)}`, desc: '请批准或拒绝；DSH 页面同时可处理，先到先得' },
    ...(why ? { sub_title_text: cardText(why, 330) } : {}),
    horizontal_content_list: [...rows, { keyname: '验证码', value: timeoutMs ? `${nonce} · ${validityText(timeoutMs)}内有效` : nonce }],
    button_list: [
      { text: '批准', key: APPROVE_BUTTON, style: 1 },
      { text: '拒绝', key: DENY_BUTTON, style: 2 },
    ],
    task_id: approvalTaskId(nonce),
  };
}

/** What to remember of an approval card, to keep its content when it is retired. */
export function approvalMemo(sessionTitle: string | null, request: ApprovalRequest, nonce: string, at: number): CardMemo {
  const { why, rows } = approvalParts(sessionTitle, request);
  return { kind: 'approval', nonce, at, toolName: cardText(request.toolName, 48), rows, ...(why ? { sub: cardText(why, 330) } : {}) };
}

/** What to remember of a question card: the questions in full, the options, the Session. */
export function questionMemo(sessionTitle: string | null, questions: readonly Question[], nonce: string, at: number): CardMemo {
  const session = { keyname: '会话', value: cardText(displayTitle(sessionTitle), 78) };
  if (questions.length === 1) {
    const options = questions[0]!.options ?? [];
    // Five options and the Session fill the six rows a card may have.
    return {
      kind: 'question', nonce, at, sub: cardText(questions[0]!.question, 330),
      rows: [...options.slice(0, MAX_CARD_BUTTONS - 1).map((option, n) => ({ keyname: `选项${n + 1}`, value: optionRow(option) })), session],
    };
  }
  const budget = Math.floor(330 / questions.length) - 6;
  return {
    kind: 'question', nonce, at, rows: [session],
    sub: questions.map((question, n) => `${n + 1}. ${cardText(question.question, budget)}`).join('\n'),
  };
}

/** The answers in words: 「方案 A」, 「自己回答：杭州」, or numbered by question when there are several. */
export function describeAnswers(questions: readonly Question[], answers: readonly QuestionAnswerItem[]): string {
  const say = (item: QuestionAnswerItem | undefined): string =>
    item ? [...item.selected, ...(item.custom ? [`自己回答：${oneLine(item.custom)}`] : [])].join('、') : '';
  if (questions.length === 1) return say(answers.find(item => item.id === questions[0]!.id) ?? answers[0]);
  const parts = questions.map((question, n) => [n + 1, say(answers.find(item => item.id === question.id))] as const);
  return parts.every(([, said]) => !said) ? '' : parts.map(([n, said]) => `${n}. ${said || '（未回答）'}`).join('；');
}

/**
 * The cards that replace the buttons once the request is settled, in the order
 * they are tried. WeCom has no disabled button, so "greyed out" means the card
 * is replaced by one without live buttons; the inert button card is the shape
 * to fall back on if the plain notice is ever rejected.
 */
/**
 * The candidates that replace a tapped or outdated card, in the order they are
 * tried. WeCom has no disabled button, so "greyed out" means a card without
 * live buttons — and what the card said is kept: the question or reason as the
 * subtitle and the facts as rows, so it reads as a record, not a blank.
 */
function settledCandidates(headline: string, detail: string, taskId: string, inertButton: string, memo?: CardMemo): TemplateCard[] {
  const base = { card_action: CARD_ACTION, main_title: { title: headline, desc: detail }, task_id: taskId };
  const kept = memo && (memo.sub || memo.rows.length)
    ? [{
      card_type: 'text_notice',
      ...base,
      ...(memo.sub ? { sub_title_text: memo.sub } : {}),
      ...(memo.rows.length ? { horizontal_content_list: memo.rows.slice(0, MAX_CARD_BUTTONS).map(row => ({ keyname: row.keyname, value: row.value })) } : {}),
    }]
    : [];
  return [
    ...kept,
    // If WeCom refuses the fuller card, the plain one still retires the buttons.
    { card_type: 'text_notice', ...base },
    {
      card_type: 'button_interaction',
      ...base,
      main_title: { title: headline, desc: `${detail} · 按钮不再可用` },
      button_list: [{ text: inertButton, key: SETTLED_BUTTON, style: 4 }],
    },
  ];
}

export function approvalSettledCards(outcome: 'allowed-once' | 'rejected' | string, toolName: string | undefined, taskId: string, memo?: CardMemo): TemplateCard[] {
  const allowed = outcome === 'allowed-once';
  const rejected = outcome === 'rejected';
  const tool = toolName ?? memo?.toolName;
  const what = tool ? ` · ${cardText(tool, 48)}` : '';
  const headline = `${allowed ? '✅ 已批准' : rejected ? '🚫 已拒绝' : '⌛ 已失效'}${what}`;
  const detail = allowed
    ? '已允许本次工具调用'
    : rejected
      ? '已拒绝本次工具调用'
      : '请求已处理或已超时，以 DSH 页面为准';
  return settledCandidates(headline, detail, taskId, allowed ? '已批准' : rejected ? '已拒绝' : '已失效', memo);
}

export function questionSettledCards(outcome: 'answered' | string, answer: string | undefined, taskId: string, memo?: CardMemo): TemplateCard[] {
  const answered = outcome === 'answered' && Boolean(answer);
  const headline = answered ? '✅ 已回答' : '⌛ 已失效';
  const detail = answered
    ? `${memo?.closed ? '回答：' : '你选择了：'}${cardText(answer ?? '', 120)}`
    : '请求已处理或已超时，以 DSH 页面为准';
  return settledCandidates(headline, detail, taskId, answered ? '已回答' : '已失效', memo);
}

/**
 * The card that replaces an administrator's picker once it is acted on.
 *
 * `summary` is the chosen Workspace or Session in words. A late tap on a page
 * of the same group gets the same outcome, so a double tap never looks like a
 * second action (and never runs one).
 */
export function adminSettledCards(outcome: AdminCardOutcome, summary: string | undefined, taskId: string): TemplateCard[] {
  const said = summary ? cardText(summary, 120) : undefined;
  switch (outcome) {
    case 'created':
      return settledCandidates('✅ 已创建会话', said ? `Workspace：${said}` : '新会话已创建并切换', taskId, '已创建');
    case 'switched':
      return settledCandidates('✅ 已切换会话', said ? `已切换到 ${said}` : '会话已切换', taskId, '已切换');
    case 'selected':
      return settledCandidates('✅ 已选择 Workspace', said ? `Workspace：${said}` : '已选择 Workspace', taskId, '已选择');
    case 'creating':
      return settledCandidates('⏳ 正在创建会话', said ? `Workspace：${said}` : '正在创建会话', taskId, '创建中');
    case 'cancelled':
      return settledCandidates('↩️ 已取消', '本次选择已取消', taskId, '已取消');
    default:
      return settledCandidates('⌛ 已失效', '请求已超时或已处理，请重新发送 /new 或 /session。', taskId, '已失效');
  }
}

/** A person's notice preference in words, shared by the command, card and page. */
export function notifyPreferenceLabel(mode: NotifyMode): string {
  switch (mode) {
    case 'interactive': return '部分接收（仅问答与审批）';
    case 'none': return '完全不接收';
    default: return '全部接收';
  }
}

/** The text fallback and `/notify` with no argument: current value plus the choices. */
export function notifySettingsText(mode: NotifyMode): string {
  return [
    title('🔔', '企业微信通知偏好'),
    '',
    `- ${field('当前', notifyPreferenceLabel(mode))}`,
    '',
    '1. 全部接收 — 本轮结果、错误、提问和审批都通知',
    '2. 部分接收（仅问答与审批） — 只通知需要回答或决定的问题和审批',
    '3. 完全不接收 — 不再自动通知（手动「发送至企业微信」和系统通知仍可用）',
    '',
    '点下面的按钮选择，或发送 /notify 1、/notify 2、/notify 3 修改；只影响你个人。',
  ].join('\n');
}

/** A `/notify` sent in a group chat: personal preferences belong to private chats. */
export function notifyPrivateOnlyText(): string {
  return [
    title('🔔', '请在单聊设置通知偏好'),
    '> 发送 /notify 和管理员的单聊沟通即可修改你自己的企业微信通知偏好；群聊不保存个人设置。',
  ].join('\n');
}

/** A `/notify` argument that is neither 1/2/3 nor a mode name. */
export function notifyInvalidText(): string {
  return [
    title('⚠️', '无法识别的通知偏好'),
    `> 发送 ${code('/notify')} 查看当前设置并用卡片选择，或发送 ${code('/notify 1')}（全部接收）、${code('/notify 2')}（部分接收）、${code('/notify 3')}（完全不接收）。`,
  ].join('\n');
}

/** The typed `/notify 1/2/3` confirmation. */
export function notifySavedText(mode: NotifyMode): string {
  return [
    title('✅', '已更新通知偏好'),
    '',
    `- ${field('当前', notifyPreferenceLabel(mode))}`,
    '',
    '之后发给你的自动通知按这个偏好处理；发送 /notify 可再次修改。',
  ].join('\n');
}

/** The preference card behind `/notify`; the owner is checked when it is tapped. */
export function notifyPreferenceCard(mode: NotifyMode, nonce: string): TemplateCard {
  const options: readonly (readonly [NotifyMode, string, string])[] = [
    ['all', '全部接收', '结果、错误、提问和审批都通知'],
    ['interactive', '部分接收', '只通知问答与审批'],
    ['none', '完全不接收', '不发送自动通知'],
  ];
  return {
    card_type: 'button_interaction',
    main_title: {
      title: '🔔 企业微信通知偏好',
      desc: cardText(`当前：${notifyPreferenceLabel(mode)} · 只影响你个人`, 90),
    },
    sub_title_text: '选择你希望在企业微信收到的自动通知',
    horizontal_content_list: options.map(([, label, detail], index) => ({
      keyname: `选项${index + 1}`,
      value: cardText(`${label} — ${detail}`, 78),
    })),
    button_list: [
      ...options.map(([, label], index) => ({ text: label, key: optionButton(index), style: 1 })),
      { text: '取消', key: CANCEL_BUTTON, style: 4 },
    ],
    task_id: notifyTaskId(nonce),
  };
}

/** The inert card that replaces a tapped `/notify` card. */
export function notifySettledCards(outcome: 'saved' | 'cancelled' | 'stale', mode: NotifyMode, taskId: string): TemplateCard[] {
  if (outcome === 'saved') {
    return settledCandidates(`✅ 已设为 ${notifyPreferenceLabel(mode)}`, '之后发给你的自动通知按这个偏好处理', taskId, '已保存');
  }
  if (outcome === 'cancelled') {
    return settledCandidates('↩️ 未修改', `当前：${notifyPreferenceLabel(mode)}`, taskId, '未修改');
  }
  return settledCandidates('⌛ 已失效', '请重新发送 /notify 修改通知偏好', taskId, '已失效');
}

/** How a request ended, for a card that outlived it: what it was settled with and what to say. */
export function closureOutcome(closed: CardClosure | undefined): { readonly outcome: string; readonly summary?: string } {
  return closed ? { outcome: closed.outcome, ...(closed.summary ? { summary: closed.summary } : {}) } : { outcome: 'expired' };
}

export function promptFailedNotice(sessionId: string, sessionTitle: string | null): string {
  return [
    `${title('⚠️', 'DSH 提交失败')} · ${sessionLabel(sessionTitle)}`,
    '> DSH 未接受这条消息，请到 DSH 页面查看详情后重试。',
    quotePointer(sessionId),
  ].join('\n');
}

/** Text fallback / the message when the upload card is switched off. */
export function fileSubmittedNotice(
  sessionTitle: string | null,
  file: { readonly name: string; readonly risks: readonly string[] },
): string {
  const lines = [
    `${title('🚀', '已提交给 DSH')} · ${sessionLabel(sessionTitle)}（含 1 个文件：${inline(file.name, 80)}）`,
    '> AI 只读取文件内容，不会运行文件；请确认来源可信。',
  ];
  if (file.risks.length) {
    lines.push('', title('⚠️', '安全提示'));
    for (const risk of file.risks.slice(0, 3)) lines.push(`- ${inline(risk, 180)}`);
    if (file.risks.length > 3) lines.push(`- 另有 ${file.risks.length - 3} 项静态检查提示，请谨慎处理。`);
  }
  return lines.join('\n');
}
