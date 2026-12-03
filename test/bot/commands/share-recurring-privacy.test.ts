import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { handleShare } from '../../../src/bot/commands/share.ts';
import { DeepLinkRepository } from '../../../src/database/repositories/deep-link.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { SharingSettingsRepository } from '../../../src/database/repositories/sharing-settings.repository.ts';
import type { Visibility } from '../../../src/database/types.ts';
import { DeepLinkService } from '../../../src/services/sharing/deep-link-service.ts';
import { PrivacyService } from '../../../src/services/sharing/privacy-service.ts';
import { asCommandContext } from '../../fixtures/doubles.ts';
import { createEventToolFixture, type EventToolFixture } from '../../services/ai/tool-handlers/events-fixtures.ts';

const NOW = '2026-11-18T12:00:00Z';
const ORIGINAL_START = '2026-11-09T09:00:00Z';
const TITLE = 'Confidential recurring consultation';
const DESCRIPTION = 'Confidential appointment notes';
const policies: {
  name: string;
  parent: Visibility;
  child?: Visibility;
  expected: Visibility;
  links: number;
}[] = [
  { name: 'private parent', parent: 'private', expected: 'private', links: 0 },
  { name: 'free/busy parent', parent: 'free_busy', expected: 'free_busy', links: 1 },
  { name: 'explicit full child', parent: 'private', child: 'full', expected: 'full', links: 1 },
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

function movedOccurrence(policy: (typeof policies)[number]) {
  const { ctx, db } = fixture;
  const userId = ctx.user.telegram_id;
  const settings = new SharingSettingsRepository(db);
  settings.ensureDefaults(userId);
  settings.update(userId, { default_visibility: 'full' });
  const parent = ctx.eventService.createEvent({
    user_id: userId,
    title: TITLE,
    description: DESCRIPTION,
    start_at: ORIGINAL_START,
    end_at: '2026-11-09T10:00:00Z',
    timezone: 'UTC',
    recurrence_rule: 'FREQ=DAILY;COUNT=1',
  });
  const child = new EventRepository(db).createException(parent.id, {
    user_id: userId,
    title: TITLE,
    description: DESCRIPTION,
    start_at: '2026-11-19T09:00:00Z',
    end_at: '2026-11-19T10:00:00Z',
    timezone: 'UTC',
    original_start_at: ORIGINAL_START,
  });
  settings.setEventVisibility(parent.id, policy.parent);
  if (policy.child !== undefined) settings.setEventVisibility(child.id, policy.child);
  expect(child.parent_event_id).toBe(parent.id);
  expect(ctx.eventService.getEventsForWeek(userId, new Date(NOW), 'UTC').map((occ) => occ.event.id)).toEqual([
    child.id,
  ]);
  return { child, privacy: new PrivacyService(settings), deepLinks: new DeepLinkService(new DeepLinkRepository(db)) };
}

async function share(args: string, privacy: PrivacyService, deepLinks: DeepLinkService): Promise<string> {
  const messages: string[] = [];
  const ctx = asCommandContext({
    args,
    dbUser: fixture.ctx.user,
    chat: { id: fixture.ctx.chatId, type: 'private' },
    send: async (text: string) => {
      messages.push(text);
    },
  });
  await handleShare(ctx, fixture.ctx.eventService, privacy, deepLinks);
  expect(messages).toHaveLength(1);
  return messages.join('\n');
}

function storedLinks() {
  return fixture.db.query<{ code: string; created_by: number }, []>('SELECT code, created_by FROM deep_links').all();
}

describe('share commands honor stored recurring occurrence privacy', () => {
  for (const policy of policies) {
    test(`${policy.name}: week sharing applies privacy to an occurrence moved from another week`, async () => {
      const { privacy, deepLinks } = movedOccurrence(policy);
      const text = await share('week', privacy, deepLinks);
      if (policy.expected === 'private') {
        expect(text).toContain('No events to share');
        expect(text).not.toContain(TITLE);
      } else if (policy.expected === 'free_busy') {
        expect(text).toContain('Busy');
        expect(text).not.toContain(TITLE);
      } else {
        expect(text).toContain(TITLE);
      }
      expect(text).not.toContain(DESCRIPTION);
      expect(storedLinks()).toEqual([]);
    });

    test(`${policy.name}: event sharing refuses a link for an inherited private occurrence`, async () => {
      const { child, privacy, deepLinks } = movedOccurrence(policy);
      const text = await share(`event ${child.id}`, privacy, deepLinks);
      const links = storedLinks();
      expect(links).toHaveLength(policy.links);
      if (policy.expected === 'private') {
        expect(text).toContain('private');
        expect(text).not.toContain(TITLE);
        expect(text).not.toContain('https://t.me/');
      } else {
        expect(links[0]?.created_by).toBe(fixture.ctx.user.telegram_id);
        expect(text).toContain(`https://t.me/bot?start=${links[0]?.code}`);
        if (policy.expected === 'free_busy') {
          expect(text).toContain('Busy');
          expect(text).not.toContain(TITLE);
        } else {
          expect(text).toContain(TITLE);
        }
      }
      expect(text).not.toContain(DESCRIPTION);
    });
  }
});
