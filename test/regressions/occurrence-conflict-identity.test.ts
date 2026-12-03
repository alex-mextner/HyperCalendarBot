import { expect, setSystemTime, test } from 'bun:test';
import { EventRepository } from '../../src/database/repositories/event.repository.ts';
import { handleUpdateEvent } from '../../src/services/ai/tool-handlers/events.ts';
import { createEventToolFixture, USER_ID } from '../services/ai/tool-handlers/events-fixtures.ts';

test('a different occurrence of the same series remains a conflict with its exact original identity', async () => {
  setSystemTime(new Date('2026-11-23T08:00:00.000Z'));
  const fixture = createEventToolFixture();
  try {
    const repo = new EventRepository(fixture.db);
    const monday = '2026-11-23T10:30:00.000Z';
    const wednesday = '2026-11-25T10:30:00.000Z';
    const parent = fixture.ctx.eventService.createEvent({
      user_id: USER_ID,
      title: 'Synthetic lesson',
      start_at: monday,
      end_at: '2026-11-23T11:30:00.000Z',
      timezone: 'Europe/Belgrade',
      recurrence_rule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
    });
    const starts = () =>
      fixture.ctx.eventService
        .getEventsInRange(USER_ID, '2026-11-23T00:00:00.000Z', '2026-12-04T00:00:00.000Z')
        .map((occurrence) => occurrence.occurrence_start);
    const before = starts();
    const result = await handleUpdateEvent(fixture.ctx, {
      event_id: parent.id,
      occurrence_start_at: monday,
      start_at: wednesday,
    });
    expect(result.success).toBe(false);
    expect(result.mutationState).toBe('not_applied');
    expect(result.error).toContain('OCCURRENCE_CONFLICT');
    expect(result.error).toContain(
      JSON.stringify({
        event_id: parent.id,
        series_id: parent.id,
        occurrence_start_at: wednesday,
        start_at: wednesday,
      }),
    );
    expect(result.error).not.toContain('separate matching event');
    expect(repo.findById(parent.id, USER_ID)).toEqual(parent);
    expect(repo.getExceptions(parent.id)).toEqual([]);
    expect(starts()).toEqual(before);
  } finally {
    fixture.db.close();
    setSystemTime();
  }
});
