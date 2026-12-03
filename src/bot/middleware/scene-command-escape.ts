// src/bot/middleware/scene-command-escape.ts

import type { Next, TelegramUpdate } from 'gramio';
import { t } from '../../config/constants.ts';
import type { User } from '../../database/types.ts';
import { readDialogueControl } from '../../services/ai/dialogue-control.ts';
import { abortConnectAuth, CONNECT_TELEGRAM_SCENE } from '../scenes/connect-telegram.scene.ts';

interface SceneData {
  name: string;
  state?: unknown;
}

interface Storage {
  get(key: string): Promise<unknown>;
  delete(key: string): boolean | undefined | Promise<boolean | undefined>;
}

interface EscapeCtx {
  is(type: string): boolean;
  from?: { id: number };
  dbUser?: User;
  send(text: string, opts?: { reply_markup?: { remove_keyboard?: boolean } }): Promise<void>;
  text?: string;
  chatId?: number;
  chatHistoryId?: number;
  update?: TelegramUpdate;
}

const SCENE_CANCEL_MESSAGES: Record<string, Record<string, string>> = {
  add_event: { ru: 'Добавление события отменено.', en: 'Event creation cancelled.' },
  edit_value: { ru: 'Редактирование отменено.', en: 'Editing cancelled.' },
  import: { ru: 'Импорт отменён.', en: 'Import cancelled.' },
  timezone: { ru: 'Настройка часового пояса отменена.', en: 'Timezone setup cancelled.' },
  onboarding: { ru: 'Настройка отменена.', en: 'Setup cancelled.' },
};

/**
 * Middleware that intercepts commands while a scene is active.
 * Clears the scene from storage and sends a named cancellation message,
 * then lets the command propagate to the command handlers — except inside the
 * Telegram-connect wizard, whose input may be a credential and goes nowhere.
 *
 * Must be registered BEFORE the scenes plugin.
 */
interface DialogueCancellationDeps {
  cancelDialogue(userId: number, chatId: number, resumeRowId?: number): void;
  clearPausedScene(userId: number): Promise<void>;
  isConnectWizardInput(context: { update?: TelegramUpdate }): boolean;
}

/** Slash-command escape for an active wizard; connect credentials remain inside their wizard. */
async function escapeSceneCommand(ctx: EscapeCtx, storage: Storage, next: Next) {
  const text = ctx.text;
  if (!text?.startsWith('/')) return next();

  const userId = ctx.from?.id;
  if (!userId) return next();

  const key = `@gramio/scenes:${userId}`;
  const sceneData = (await storage.get(key)) as SceneData | null;
  if (!sceneData) return next();

  await storage.delete(key);

  const lang = (ctx.dbUser?.language ?? 'en') as 'en' | 'ru';

  // At the connect wizard's prompts a "/…" text may be the 2FA password: end the wizard like its
  // cancel button (stop the login, drop its temp session) and hand it to no command handler or AI.
  // The connect-wizard guard has already taken the message off the chat.
  if (sceneData.name === CONNECT_TELEGRAM_SCENE) {
    await abortConnectAuth(userId, sceneData.state);
    await ctx.send(t(lang).connectTelegram.authCancelled, { reply_markup: { remove_keyboard: true } });
    return;
  }

  const message = SCENE_CANCEL_MESSAGES[sceneData.name]?.[lang] ?? (lang === 'ru' ? 'Отменено.' : 'Cancelled.');

  await ctx.send(message, { reply_markup: { remove_keyboard: true } });

  // /cancel has no command handler — don't propagate to avoid "unknown command" fallback
  const isCancel = text === '/cancel' || text.startsWith('/cancel@');
  if (isCancel) return;

  return next();
}

export function createSceneCommandEscape(storage: Storage, cancellation?: DialogueCancellationDeps) {
  return async (context: unknown, next: Next) => {
    const ctx = context as EscapeCtx;
    if (!ctx.is('message')) return next();

    const text = ctx.text;
    const control = text && !cancellation?.isConnectWizardInput(ctx) ? readDialogueControl(text) : undefined;
    if (control && cancellation && ctx.from?.id) {
      const userId = ctx.from.id;
      // No await before revocation: a concurrent model/tool response already sees the abort signal.
      cancellation.cancelDialogue(userId, ctx.chatId ?? userId, control.remainder ? ctx.chatHistoryId : undefined);
      await storage.delete(`@gramio/scenes:${userId}`);
      await cancellation.clearPausedScene(userId);
      if (control.remainder) return next();
      await ctx.send(t(ctx.dbUser?.language ?? 'en').cancelled, { reply_markup: { remove_keyboard: true } });
      return;
    }
    return escapeSceneCommand(ctx, storage, next);
  };
}
