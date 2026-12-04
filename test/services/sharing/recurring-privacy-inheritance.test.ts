import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { SharingSettingsRepository } from '../../../src/database/repositories/sharing-settings.repository.ts';
import type { Visibility } from '../../../src/database/types.ts';
import { InlineService } from '../../../src/services/sharing/inline-service.ts';
import { PrivacyService } from '../../../src/services/sharing/privacy-service.ts';
import { SharingService } from '../../../src/services/sharing/sharing-service.ts';
import { createEventToolFixture, type EventToolFixture } from '../ai/tool-handlers/events-fixtures.ts';

const NOW = '2026-11-18T12:00:00Z';
const ORIGINAL_START = '2026-11-09T09:00:00Z';
const CHILD_TITLE = 'Confidential moved appointment';

const policies: {
  label: string;
  parent: Visibility;
  child?: Visibility;
  expected: Visibility;
  titles: string[];
}[] = [
  { label: 'private parent', parent: 'private', expected: 'private', titles: [] },
  { label: 'free/busy parent', parent: 'free_busy', expected: 'free_busy', titles: ['09:00 Busy'] },
  {
    label: 'explicit full child',
    parent: 'private',
    child: 'full',
    expected: 'full',
    titles: [`09:00 ${CHILD_TITLE}`],
  },
];

let fixture: EventToolFixture;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  fixture = createEventToolFixture();
});

afterEach(() => {
  fixture.db.close();
  setSystemTime();
});

function persistedMovedChild() {
  const { db, ctx } = fixture;
  const userId = ctx.user.telegram_id;
  const settings = new SharingSettingsRepository(db);
  settings.ensureDefaults(userId);
  settings.update(userId, { default_visibility: 'full' });
  const privacy = new PrivacyService(settings);
  const parent = ctx.eventService.createEvent({
    user_id: userId,
    title: 'Stored recurring series',
    start_at: ORIGINAL_START,
    end_at: '2026-11-09T10:00:00Z',
    timezone: 'UTC',
    recurrence_rule: 'FREQ=DAILY;COUNT=1',
  });
  // Supported stored exception: its single original occurrence was moved into another week.
  const child = new EventRepository(db).createException(parent.id, {
    user_id: userId,
    title: CHILD_TITLE,
    start_at: '2026-11-19T09:00:00Z',
    end_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
    original_start_at: ORIGINAL_START,
  });
  const week = ctx.eventService.getEventsForWeek(userId, new Date(NOW), 'UTC');
  expect(child.parent_event_id).toBe(parent.id);
  expect(week.map((occurrence) => occurrence.event.id)).toEqual([child.id]);
  expect(Date.parse(week[0]?.occurrence_start ?? '')).toBe(Date.parse('2026-11-19T09:00:00Z'));
  return { userId, settings, privacy, parent, child, week };
}

function configurePrivacy(policy: (typeof policies)[number]) {
  const state = persistedMovedChild();
  state.settings.setEventVisibility(state.parent.id, policy.parent);
  if (policy.child !== undefined) state.settings.setEventVisibility(state.child.id, policy.child);
  // Existing two-argument callers retain their explicit-child/default behavior.
  expect(state.privacy.resolveVisibility(state.userId, state.child.id)).toBe('full');
  return state;
}

describe('stored recurring child sharing privacy', () => {
  for (const policy of policies) {
    for (const kind of ['agenda_week', 'search'] as const) {
      test(`${policy.label}: ${kind} honors the series override`, () => {
        const { userId, privacy, parent, child } = configurePrivacy(policy);
        const inline = new InlineService(fixture.ctx.eventService, privacy);
        const intent = kind === 'search' ? { type: kind, query: CHILD_TITLE } : { type: kind };
        const results = inline.buildResults(userId, intent, 'UTC');
        expect(results.map((item) => item.title)).toEqual(policy.titles);
        if (policy.expected !== 'full') expect(JSON.stringify(results)).not.toContain(CHILD_TITLE);
        expect(privacy.resolveVisibility(userId, child.id, parent.id)).toBe(policy.expected);
      });
    }

    test(`${policy.label}: sharing projection honors the series override`, () => {
      const { userId, privacy, parent, child, week } = configurePrivacy(policy);
      const sharing = new SharingService((requestedUserId) => {
        expect(requestedUserId).toBe(userId);
        return week;
      }, privacy);
      const result = sharing.getAgendaForSharing(userId, new Date('2026-11-19T12:00:00Z'), 'UTC');
      expect(result.map((item) => item.eventId)).toEqual(policy.expected === 'private' ? [] : [child.id]);
      expect(result.map((item) => item.visibility)).toEqual(policy.expected === 'private' ? [] : [policy.expected]);
      expect(privacy.resolveVisibility(userId, child.id, parent.id)).toBe(policy.expected);
    });
  }
});
