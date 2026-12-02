/** Telegram exposes ordinary reply thread IDs too; only real topics have independent pin ownership. */
interface TopicMessage {
  readonly threadId?: number;
  isTopicMessage?(): boolean;
}

export function forumTopicId(context: (TopicMessage & { message?: TopicMessage }) | undefined): number | undefined {
  const message = context?.message ?? context;
  return message?.isTopicMessage?.() ? message.threadId : undefined;
}
