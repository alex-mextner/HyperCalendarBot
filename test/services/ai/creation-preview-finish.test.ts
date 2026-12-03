import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { CalendarBotAgent } from '../../../src/services/ai/agent.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';
import { createAgentRunFixture, makeStreamImpl } from './agent-run-helpers.ts';

afterEach(() => setSystemTime());
test('a final-history failure cannot lose the preview of an event already created', async () => {
  setSystemTime(new Date('2026-11-18T12:00:00Z'));
  const { db, ctx, config, sender } = createAgentRunFixture();
  const images: string[] = [];
  const { delivery } = makeImageDelivery(async (job) => {
    images.push(job.type);
    return png();
  });
  ctx.imageDelivery = delivery;
  ctx.toolOrigin = 'intent_workflow';
  sender.sendPhoto = async () => ({ message_id: 70 });
  const { impl } = makeStreamImpl([
    {
      kind: 'tool',
      callId: 'create',
      name: 'create_event',
      input: { title: 'Saved', start_at: '2026-11-19T09:00:00Z' },
    },
    { kind: 'text', text: 'Created Saved.' },
  ]);
  const agent = new CalendarBotAgent(config, sender, { streamImpl: impl });
  const save = agent.saveAssistantTurn.bind(agent);
  const failingSave = spyOn(agent, 'saveAssistantTurn').mockImplementation((context, message, skipIds) => {
    if (message.role === 'assistant' && typeof message.content === 'string' && message.content)
      throw new Error('Synthetic final history failure');
    save(context, message, skipIds);
  });
  try {
    await expect(agent.run(ctx)).rejects.toThrow('Synthetic final history failure');
    await delivery.whenIdle();
    expect(ctx.eventService.getEvent(1, ctx.user.telegram_id)?.title).toBe('Saved');
    expect(images).toEqual(['weekly-overview']);
  } finally {
    failingSave.mockRestore();
    await delivery.whenIdle();
    db.close();
  }
});
