import type { Bot, TelegramReactionTypeEmojiEmoji } from 'gramio';
import { InlineKeyboard, Keyboard } from 'gramio';
import { CB } from '../../config/constants.ts';
import type { ParseMode } from '../../utils/telegram.ts';
import { groupRsvpKeyboard, invitationRsvpKeyboard } from '../sharing/invitation-rsvp-keyboard.ts';
import { askUserCallbackData } from './ask-user-buttons.ts';
import type { InvitationKeyboardVariant, TelegramSender } from './types.ts';

interface TelegramSenderOptions {
  sendAsConnectedUser?: (
    inviterId: number,
    targetId: number,
    text: string,
    username?: string,
    meta?: { invitationId?: number },
  ) => Promise<boolean>;
}

export function createTelegramSender(bot: Bot, options?: TelegramSenderOptions): TelegramSender {
  return {
    async sendMessage(chatId: number, text: string, parseMode?: ParseMode, topicThreadId?: number) {
      const result = await bot.api.sendMessage({
        chat_id: chatId,
        ...(topicThreadId ? { message_thread_id: topicThreadId } : {}),
        text,
        ...(parseMode ? { parse_mode: parseMode } : {}),
      });
      return { message_id: result.message_id };
    },
    async sendMessageWithKeyboard(chatId: number, text: string, keyboard: InlineKeyboard) {
      const result = await bot.api.sendMessage({
        chat_id: chatId,
        text,
        reply_markup: keyboard,
      });
      return { message_id: result.message_id };
    },
    async editMessageText(chatId: number, messageId: number, text: string, parseMode?: ParseMode) {
      await bot.api.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(parseMode ? { parse_mode: parseMode } : {}),
      });
    },
    async sendButtons(chatId: number, text: string, buttons: string[], parseMode?: ParseMode, userId?: number) {
      const kb = new InlineKeyboard();
      for (const [index, btn] of buttons.entries()) {
        kb.text(btn, askUserCallbackData(index, btn, userId)).row();
      }
      const result = await bot.api.sendMessage({
        chat_id: chatId,
        text,
        reply_markup: kb,
        ...(parseMode ? { parse_mode: parseMode } : {}),
      });
      return { message_id: result.message_id };
    },
    async sendDocument(chatId: number, document: File, caption: string, topicThreadId?: number) {
      const result = await bot.api.sendDocument({
        chat_id: chatId,
        document,
        caption,
        ...(topicThreadId ? { message_thread_id: topicThreadId } : {}),
      });
      return { message_id: result.message_id };
    },
    async sendPhoto(chatId: number, photo: File, topicThreadId?: number) {
      const result = await bot.api.sendPhoto({
        chat_id: chatId,
        photo,
        ...(topicThreadId ? { message_thread_id: topicThreadId } : {}),
      });
      return { message_id: result.message_id };
    },
    async pinChatMessage(chatId: number, messageId: number, options: { disable_notification: boolean }) {
      return bot.api.pinChatMessage({
        chat_id: chatId,
        message_id: messageId,
        disable_notification: options.disable_notification,
      });
    },
    async unpinChatMessage(chatId: number, messageId: number) {
      return bot.api.unpinChatMessage({ chat_id: chatId, message_id: messageId });
    },
    async sendInvitation(
      inviteeId: number,
      text: string,
      invitationId: number,
      lang: string,
      variant: InvitationKeyboardVariant,
    ) {
      const inviteeLang = lang === 'ru' ? 'ru' : 'en';
      const kb =
        variant.kind === 'group'
          ? groupRsvpKeyboard(variant.eventId, inviteeLang, variant.place)
          : invitationRsvpKeyboard(invitationId, inviteeLang, variant.place);
      try {
        const result = await bot.api.sendMessage({
          chat_id: inviteeId,
          text,
          parse_mode: 'HTML',
          reply_markup: kb,
        });
        return { message_id: result.message_id };
      } catch {
        return null;
      }
    },
    async sendEditProposal(creatorId: number, text: string, proposalId: number) {
      const kb = new InlineKeyboard()
        .text('✅ Accept', `${CB.EDIT_PROPOSAL}:accept:${proposalId}`)
        .text('❌ Reject', `${CB.EDIT_PROPOSAL}:reject:${proposalId}`);
      try {
        const result = await bot.api.sendMessage({
          chat_id: creatorId,
          text,
          parse_mode: 'HTML',
          reply_markup: kb,
        });
        return { message_id: result.message_id };
      } catch {
        return null;
      }
    },
    async sendUserPicker(chatId: number, text: string, requestId: number) {
      const kb = new Keyboard()
        .requestUsers('👤 Выбрать участников', requestId, {
          user_is_bot: false,
          max_quantity: 10,
          request_name: true,
          request_username: true,
        })
        .resized()
        .oneTime();
      const result = await bot.api.sendMessage({
        chat_id: chatId,
        text,
        reply_markup: kb,
      });
      return { message_id: result.message_id };
    },
    sendAsConnectedUser: options?.sendAsConnectedUser,
    async deleteMessage(chatId: number, messageId: number) {
      await bot.api.deleteMessage({ chat_id: chatId, message_id: messageId });
    },
    async setReaction(chatId: number, messageId: number, emoji: string) {
      await bot.api.setMessageReaction({
        chat_id: chatId,
        message_id: messageId,
        reaction: [{ type: 'emoji', emoji: emoji as TelegramReactionTypeEmojiEmoji }],
      });
    },
    async sendChatAction(chatId: number, action: 'typing') {
      await bot.api.sendChatAction({ chat_id: chatId, action });
    },
  };
}
