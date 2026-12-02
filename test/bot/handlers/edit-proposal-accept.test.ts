// #733: the owner's Accept on an edit proposal applied the stored changes verbatim. A proposal row
// carrying location_verified or a resolved place (made before handleProposeEdit filtered them, or
// written by any other path) turned a made-up address into a confirmed venue with one tap, and an
// accepted location text never reached the creator's place picker.
// Real SQLite repositories, the real callback handler and the real verification service with a
// scripted geocoder.
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { Scene } from '@gramio/scenes';
import { createCallbackHandler } from '../../../src/bot/handlers/callback.handler.ts';
import type { BotCallbackContext } from '../../../src/bot/types.ts';
import { CB } from '../../../src/config/constants.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { AgendaRepository } from '../../../src/database/repositories/agenda.repository.ts';
import { EditProposalRepository } from '../../../src/database/repositories/edit-proposal.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { HolidayRepository } from '../../../src/database/repositories/holiday.repository.ts';
import { InvitationRepository } from '../../../src/database/repositories/invitation.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { User } from '../../../src/database/types.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { HolidayService } from '../../../src/services/holiday/holiday-service.ts';
import { AddressCache } from '../../../src/services/location/address-cache.ts';
import type { GeocodedLocation } from '../../../src/services/location/geocoding-service.ts';
import { InMemoryLocationCandidateStore } from '../../../src/services/location/location-candidate-store.ts';
import { LocationVerificationService } from '../../../src/services/location/location-verification-service.ts';
import { NotificationPreferencesService } from '../../../src/services/notification/preferences.ts';

const OWNER_ID = 3101;
const INVITEE_ID = 3202;

/** The place the creator confirmed by tapping a candidate. */
const CONFIRMED_PLACE = {
  resolved_address: 'Example Boulevard 7, Sampletown',
  latitude: 52.11,
  longitude: 4.28,
  google_maps_url: 'https://www.google.com/maps/place/?q=place_id:SYNTHETIC_CONFIRMED',
  location_verified: 1,
  venue_name: 'Seaside Hotel Example',
};

/** What an injected proposal claims: a made-up address marked as verified. */
const CLAIMED_PLACE = {
  location_verified: '1',
  resolved_address: 'Fake Street 1, Nowhere',
  latitude: '10.5',
  longitude: '20.5',
  google_maps_url: 'https://www.google.com/maps/search/?api=1&query=10.5,20.5',
  venue_name: 'Fake Venue',
};

const HARBOUR_CAFE: GeocodedLocation = {
  formattedAddress: 'Harbour Street 3, Sampletown',
  latitude: 52.2,
  longitude: 4.3,
  city: 'Sampletown',
  country: 'Exampleland',
  placeId: 'SYNTHETIC_HARBOUR',
  googleMapsUrl: 'https://www.google.com/maps/place/?q=place_id:SYNTHETIC_HARBOUR',
  venueName: 'Harbour Cafe',
};

let db: Database;
afterEach(() => db.close());

function setup(options: { confirmed: boolean }) {
  db = new Database(':memory:');
  runMigrations(db, migrations);
  const users = new UserRepository(db);
  const owner = users.create({ telegram_id: OWNER_ID, language: 'en', timezone: 'UTC' });
  users.create({ telegram_id: INVITEE_ID, language: 'en', timezone: 'UTC' });
  const events = new EventRepository(db);
  const event = events.create({
    user_id: OWNER_ID,
    title: 'Dinner',
    start_at: '2026-10-05T17:00:00Z',
    end_at: '2026-10-05T18:00:00Z',
    timezone: 'UTC',
    location: 'seaside hotel',
  });
  if (options.confirmed) events.updateLocationFields(event.id, CONFIRMED_PLACE);
  const invitations = new InvitationRepository(db);
  invitations.create({ event_id: event.id, inviter_id: OWNER_ID, invitee_id: INVITEE_ID });
  const proposals = new EditProposalRepository(db);

  const toOwner: { text: string; callbacks: string[] }[] = [];
  let ownerWasAsked = Promise.withResolvers<void>();
  const redis = new Map<string, string>();
  const locationVerification = new LocationVerificationService({
    geocodingService: {
      findPlace: async (text) => (text === 'harbour cafe' ? [HARBOUR_CAFE] : []),
      geocodeAddress: async () => [],
      reverseGeocode: async () => null,
      locateArea: async () => null,
    },
    addressCache: new AddressCache({
      get: async (key) => redis.get(key) ?? null,
      compareAndSet: async (key, expected, value) => {
        if ((redis.get(key) ?? null) !== expected) return false;
        redis.set(key, value);
        return true;
      },
    }),
    eventRepo: events,
    userRepo: users,
    invitationRepo: invitations,
    agendaRepository: new AgendaRepository(db),
    candidateStore: new InMemoryLocationCandidateStore(),
    sendMessage: async (_userId, text, opts) => {
      const markup = opts?.reply_markup;
      const rows = markup && 'inline_keyboard' in markup ? markup.inline_keyboard : [];
      toOwner.push({ text, callbacks: rows.flat().flatMap((b) => (b.callback_data ? [b.callback_data] : [])) });
      ownerWasAsked.resolve();
    },
  });

  const handler = createCallbackHandler(
    new EventService({ eventRepo: events }),
    new Scene('unused'),
    new HolidayService(new HolidayRepository(db)),
    new NotificationPreferencesService(new NotificationPreferencesRepository(db)),
    {
      editProposalDeps: { editProposalRepo: proposals, sendMessage: async () => {} },
      userRepo: users,
      locationVerification,
    },
  );

  /** The owner taps Accept on the proposal; resolves once the handler finished. */
  async function ownerAccepts(changes: { [field: string]: string | null }, user: User = owner) {
    const proposal = proposals.create({
      event_id: event.id,
      proposer_id: INVITEE_ID,
      changes: JSON.stringify(changes),
    });
    ownerWasAsked = Promise.withResolvers<void>();
    const tap = {
      data: `${CB.EDIT_PROPOSAL}:accept:${proposal.id}`,
      chatId: OWNER_ID,
      dbUser: user,
      from: { id: OWNER_ID },
      answer: async () => {},
      editText: async () => {},
      message: { id: 1, text: '', chat: { id: OWNER_ID, type: 'private' }, send: async () => {} },
    };
    // The handler reads only these fields; the one cast in this file
    await handler(tap as unknown as BotCallbackContext);
    return proposals.findById(proposal.id);
  }

  return {
    event,
    toOwner,
    ownerAccepts,
    ownerWasAsked: () => ownerWasAsked.promise,
    stored: () => events.findById(event.id, OWNER_ID),
  };
}

describe('accepting an edit proposal never confirms a place on the proposer’s word (#733)', () => {
  test('claimed verification columns are dropped; the rest of the proposal applies', async () => {
    const s = setup({ confirmed: false });

    const proposal = await s.ownerAccepts({ title: 'Dinner at eight', ...CLAIMED_PLACE });

    expect(proposal?.status).toBe('accepted');
    const stored = s.stored();
    expect(stored?.title).toBe('Dinner at eight');
    expect(stored?.location).toBe('seaside hotel');
    expect(stored?.location_verified).toBe(0);
    expect(stored?.resolved_address).toBeNull();
    expect(stored?.latitude).toBeNull();
    expect(stored?.longitude).toBeNull();
    expect(stored?.google_maps_url).toBeNull();
    expect(stored?.venue_name).toBeNull();
    expect(s.toOwner).toEqual([]);
  });

  test('a place the creator confirmed is not overwritten by a claimed one', async () => {
    const s = setup({ confirmed: true });

    await s.ownerAccepts({ title: 'Dinner at eight', ...CLAIMED_PLACE });

    const stored = s.stored();
    expect(stored?.title).toBe('Dinner at eight');
    expect(stored).toMatchObject({ location: 'seaside hotel', ...CONFIRMED_PLACE });
  });

  test('an accepted location text leaves the event unverified and asks the owner through the picker', async () => {
    const s = setup({ confirmed: true });

    await s.ownerAccepts({ location: 'harbour cafe', ...CLAIMED_PLACE });
    await s.ownerWasAsked();

    const stored = s.stored();
    expect(stored?.location).toBe('harbour cafe');
    expect(stored?.location_verified).toBe(0);
    expect(stored?.resolved_address).toBeNull();
    expect(stored?.venue_name).toBeNull();
    expect(s.toOwner).toHaveLength(1);
    expect(s.toOwner[0]?.text).toContain('Harbour Cafe');
    expect(s.toOwner[0]?.callbacks.every((data) => data.startsWith(`${CB.LOCATION_CANDIDATE}:${s.event.id}:`))).toBe(
      true,
    );
    expect(s.toOwner[0]?.callbacks.at(-1)).toEndWith(':keep');
  });

  test('an accepted proposal that keeps the location text keeps the confirmed place and asks nothing', async () => {
    const s = setup({ confirmed: true });

    await s.ownerAccepts({ location: 'seaside hotel', title: 'Dinner at eight' });

    expect(s.stored()).toMatchObject({ location: 'seaside hotel', ...CONFIRMED_PLACE });
    expect(s.toOwner).toEqual([]);
  });

  test('an accepted removal drops the confirmed place with the text', async () => {
    const s = setup({ confirmed: true });

    await s.ownerAccepts({ location: null });

    const stored = s.stored();
    expect(stored?.location).toBeNull();
    expect(stored?.location_verified).toBe(0);
    expect(stored?.resolved_address).toBeNull();
    expect(stored?.venue_name).toBeNull();
    expect(s.toOwner).toEqual([]);
  });
});
