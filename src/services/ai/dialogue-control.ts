/** An explicit dialogue control, distinct from requests to cancel a calendar event. */
export interface DialogueControl {
  /** A replacement request after a separate cancellation/task-switch line, or empty for Cancel alone. */
  remainder: string;
}

const CANCEL_LINE =
  /^(?:\/cancel(?:@[a-z0-9_]+)?|отмена|отмени|cancel|stop|забей|не надо|never\s?mind|forget it)[.!\s]*$/iu;
const NEW_TASK_LINE = /^(?:другая задача|новая задача|new task)[.!:\s]*$/iu;

export function readDialogueControl(text: string): DialogueControl | undefined {
  const lines = text.trim().split(/\r?\n/);
  const first = lines[0]?.trim() ?? '';
  if (!CANCEL_LINE.test(first) && !NEW_TASK_LINE.test(first)) return undefined;
  lines.shift();
  while (lines.length > 0 && (!lines[0]?.trim() || NEW_TASK_LINE.test(lines[0].trim()))) lines.shift();
  return { remainder: lines.join('\n').trim() };
}

/** The bot-added Cancel labels; a choice such as "cancel tomorrow's event" remains an ordinary answer. */
export function isCancelAnswer(text: string): boolean {
  return /^(?:отмена|cancel)$/iu.test(text.trim());
}
