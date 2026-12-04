// Sends a command picture back to the same chat. Ordinary previews stay unpinned.
import type { PictureRequest } from '../../services/image/queue-picture.ts';
import { forumTopicId } from '../forum-topic.ts';
import type { BotCallbackContext, BotCommandContext } from '../types.ts';

type PictureContext = BotCommandContext | BotCallbackContext;

/** The transport half of a PictureRequest for a private-chat command. */
export function commandPictureTransport(
  ctx: PictureContext,
  chatId: number,
): Pick<PictureRequest, 'chatId' | 'topicThreadId' | 'requestId' | 'sendPhoto' | 'sendDocument' | 'notify'> {
  return {
    chatId,
    topicThreadId: forumTopicId(ctx),
    requestId: ctx.id,
    sendPhoto: async (file) => (await ctx.sendPhoto(file)).id,
    sendDocument: async (file, options) => (await ctx.sendDocument(file, options)).id,
    notify: (text) => ctx.send(text),
  };
}
