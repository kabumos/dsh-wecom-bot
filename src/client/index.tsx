/**
 * Browser half of the WeCom Bot plugin: its own page in DSH's Settings panel.
 *
 * The DSH Web shell loads `dist/client.js`, a CommonJS bundle wrapped in
 * `window.__ModuleLoader__.load({ id, factory })` by scripts/build-client.mjs.
 * `react`, `react/jsx-runtime` and `@deepseek-ai/dsh-client-ui-primitives`
 * stay external: the shell supplies them through the factory's `require`.
 *
 * Module map (src/client):
 *   index.tsx        registration on the `settings.section` slot
 *                    (+ the assistant-actions share button, + display-only
 *                    Session-list owner notes)
 *   components/      one file per section (连接, 待授权, 用户分组 + 成员表, 管理员,
 *                    高级设置), ui.tsx building blocks, icons.tsx DSH icons by name
 *   hooks.ts         Config form, credential and state-route bindings
 *   model.ts         pure draft/diff/validation/filter helpers
 *   api.ts           state route and credential Remote helpers
 *   styles.ts        theme-token stylesheet
 */
import { CONFIG_NAMESPACE, type ShareRecipient } from '../shared/protocol.ts';
import { shareReplyToWecom } from './api.ts';
import { SETTINGS_SECTION_LABEL, SettingsPage } from './components/SettingsPage.tsx';
import { SessionOwnerHoverMark, SessionOwnerRowMark, type SessionOwnerSlotProps } from './components/SessionOwnerMark.tsx';
import { createSessionOwnerStore } from './session-owners.ts';
import { ShareToWecom, type ShareActionProps } from './components/ShareToWecom.tsx';
import { insertStyles } from './styles.ts';
import type { ClientContext, ClientRemote, ConfigForms, SessionNavigation, SlotRegistry } from './types.ts';

export const inject = ['slots', 'configForms', 'remote', 'remote.credentials'];

export function apply(ctx: ClientContext): void {
  const slots = ctx.get('slots') as SlotRegistry | undefined;
  const forms = ctx.get('configForms') as ConfigForms | undefined;
  const remote = ctx.get('remote') as ClientRemote | undefined;
  if (!slots || !forms) return;
  // Resolve at the click, not during apply: the navigation service can be
  // restored independently while the plugin settings page remains mounted.
  const openSession = (sessionId: string): void => {
    const navigation = ctx.get('uiWorkspace') as SessionNavigation | undefined;
    if (!navigation || typeof navigation.openSession !== 'function') {
      throw new Error('DSH 会话导航暂不可用，请刷新页面后重试。');
    }
    navigation.openSession(sessionId);
  };
  ctx.effect(() => insertStyles(), 'wecom-bot: styles');
  // One page, listed in DSH's Settings panel. Plugin Manager attaches the
  // same `settings.section` entry to this bundle's component row; no separate
  // bundle-config registration is needed.
  ctx.effect(() => forms.whileServed([CONFIG_NAMESPACE], () => slots.inject('settings.section', () => slots.register(
    { name: 'settings.section', id: 'wecom-bot', order: 40, label: SETTINGS_SECTION_LABEL },
    () => <SettingsPage scope={forms.get(CONFIG_NAMESPACE)} remote={remote} onOpenSession={openSession} />,
  ))), 'wecom-bot: settings section');
  // Display-only owner notes in DSH's Session list. They are read from the
  // authenticated local route and never enter titles, prompts or WeCom messages.
  const owners = createSessionOwnerStore();
  ctx.effect(() => owners.start(), 'wecom-bot: session owner poller');
  const ownerInjected = (): Pick<SessionOwnerSlotProps, 'owners'> => ({ owners });
  // The browsing region declares the row child slots only when its own
  // occupant registers, after `sidebar.workspaces` itself exists; inject each
  // row slot directly so a late declaration is awaited instead of throwing.
  ctx.effect(() => slots.inject('sidebar.workspaces', () => {
    const disposeRow = slots.inject('sidebar.session.row.trailing', () => slots.register<SessionOwnerSlotProps>({
      name: 'sidebar.session.row.trailing', id: 'wecom-bot.owner', order: 50, inject: ownerInjected,
    }, SessionOwnerRowMark));
    const disposeHover = slots.inject('sidebar.session.row.hover', () => slots.register<SessionOwnerSlotProps>({
      name: 'sidebar.session.row.hover', id: 'wecom-bot.owner', order: 50, inject: ownerInjected,
    }, SessionOwnerHoverMark));
    return () => {
      disposeRow();
      disposeHover();
    };
  }), 'wecom-bot: session owner marks');
  // Assistant-message action: re-send one reply to the WeCom chats that
  // already receive this Session's notices.
  ctx.effect(() => slots.inject('conversation.chat.assistant-actions', () => slots.register<ShareActionProps>({
    name: 'conversation.chat.assistant-actions',
    id: 'wecom-bot.share',
    order: 30,
    inject: (sessionId: string) => ({
      share: (messageId: string, recipient?: ShareRecipient) => shareReplyToWecom(sessionId, messageId, recipient),
    }),
  }, ShareToWecom)), 'wecom-bot: share reply to WeCom');
}
