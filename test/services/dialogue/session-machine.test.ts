// test/services/dialogue/session-machine.test.ts
import { describe, expect, test } from 'bun:test';
import { checkReadiness, nextQuestion } from '../../../src/services/dialogue/session-machine.ts';
import { emptyDraft } from '../../../src/services/dialogue/v3-types.ts';

describe('nextQuestion — adaptive order, never a fixed sequence', () => {
  test('an empty draft asks for title first', () => {
    expect(nextQuestion(emptyDraft('personal'))?.field).toBe('title');
  });

  test('a draft with a title but no schedule asks for schedule next', () => {
    const draft = { ...emptyDraft('personal'), title: 'Meeting' };
    expect(nextQuestion(draft)?.field).toBe('schedule');
  });

  test('a fully specified title+schedule draft asks nothing — people is never forced', () => {
    const draft = {
      ...emptyDraft('personal'),
      title: 'Meeting',
      schedule: { kind: 'timed' as const, startAt: '2026-09-30T12:00:00.000Z' },
    };
    expect(nextQuestion(draft)).toBeNull();
  });
});

describe('checkReadiness — no redundant confirmation once every required/blocking field resolves', () => {
  test('an empty draft is never ready', () => {
    const check = checkReadiness(emptyDraft('personal'), {
      fuzzyPeople: [],
      negated: false,
      unresolvedPeopleNames: [],
    });
    expect(check.ready).toBe(false);
    expect(check.blockedBy).toEqual([{ kind: 'missing_title' }, { kind: 'missing_schedule' }]);
  });

  test('title+schedule with no pending fuzzy people is ready — executes once, no extra question', () => {
    const draft = {
      ...emptyDraft('personal'),
      title: 'Meeting',
      schedule: { kind: 'timed' as const, startAt: '2026-09-30T12:00:00.000Z' },
    };
    expect(checkReadiness(draft, { fuzzyPeople: [], negated: false, unresolvedPeopleNames: [] })).toEqual({
      ready: true,
      blockedBy: [],
    });
  });

  test('a single unconfirmed fuzzy person still blocks readiness even though it is optional', () => {
    const draft = {
      ...emptyDraft('personal'),
      title: 'Meeting',
      schedule: { kind: 'timed' as const, startAt: '2026-09-30T12:00:00.000Z' },
    };
    const check = checkReadiness(draft, {
      fuzzyPeople: [{ rawName: 'Kristin', candidates: [] }],
      negated: false,
      unresolvedPeopleNames: [],
    });
    expect(check.ready).toBe(false);
    expect(check.blockedBy).toEqual([{ kind: 'unconfirmed_person', rawName: 'Kristin' }]);
  });

  test('a negated turn blocks even a fully specified draft — never silently executes a "don\'t create" request', () => {
    const draft = {
      ...emptyDraft('personal'),
      title: 'Meeting',
      schedule: { kind: 'timed' as const, startAt: '2026-09-30T12:00:00.000Z' },
    };
    const check = checkReadiness(draft, { fuzzyPeople: [], negated: true, unresolvedPeopleNames: [] });
    expect(check.ready).toBe(false);
    expect(check.blockedBy).toContainEqual({ kind: 'negated' });
  });

  test('an explicit name that matched no contact at all blocks readiness — never silently created without them', () => {
    const draft = {
      ...emptyDraft('personal'),
      title: 'Meeting',
      schedule: { kind: 'timed' as const, startAt: '2026-09-30T12:00:00.000Z' },
    };
    const check = checkReadiness(draft, { fuzzyPeople: [], negated: false, unresolvedPeopleNames: ['Zorblax'] });
    expect(check.ready).toBe(false);
    expect(check.blockedBy).toContainEqual({ kind: 'unresolved_person', rawName: 'Zorblax' });
  });
});
