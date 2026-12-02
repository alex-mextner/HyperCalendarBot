// src/bot/scenes/index.ts
import { scenes } from '@gramio/scenes';
import type { DatabaseService } from '../../database/index.ts';
import type { EventService } from '../../services/event/event-service.ts';
import type { HolidayService } from '../../services/holiday/holiday-service.ts';
import type { CreationPreviewNotifier } from '../../services/image/creation-preview.ts';
import type { LocationVerificationService } from '../../services/location/location-verification-service.ts';
import type { NotificationPreferencesService } from '../../services/notification/preferences.ts';
import type { DeepLinkService } from '../../services/sharing/deep-link-service.ts';
import type { InvitationService } from '../../services/sharing/invitation-service.ts';
import type { UserResolverComposer } from '../middleware/user-resolver.ts';
import { createAddEventScene } from './add-event.scene.ts';
import { wrapWithChatId } from './chat-scoped-storage.ts';
import type { ConnectTelegramConfig } from './connect-telegram.scene.ts';
import { createConnectTelegramScene } from './connect-telegram.scene.ts';
import { createConnectWizardTraces, trackConnectWizard } from './connect-wizard-trace.ts';
import { createEditValueScene } from './edit-value.scene.ts';
import { createImportScene } from './import.scene.ts';
import { createOnboardingScene } from './onboarding.scene.ts';
import { createSceneStorage } from './storage.ts';
import { createTimezoneScene } from './timezone.scene.ts';

interface ConnectTelegramSceneDeps {
  invitationService?: InvitationService;
  sendAsConnectedUser?: (
    inviterId: number,
    targetId: number,
    text: string,
    username?: string,
    meta?: { invitationId?: number },
  ) => Promise<boolean>;
  deepLinkService?: DeepLinkService;
  botUsername?: string;
}

/**
 * Build the SQLite-backed, chat-scoped scene storage. Every write and delete of a scene row also
 * updates that chat's connect-wizard trace (see connect-wizard-trace.ts).
 * Split out so that msgDeps can reference it BEFORE scenes are constructed —
 * the scene plugin is built last, once the closures it receives exist, avoiding late-bound refs.
 */
export function createScopedSceneStorage(db: DatabaseService): ReturnType<typeof createSceneStorage> {
  const storage = trackConnectWizard(createSceneStorage(db.db), createConnectWizardTraces(db.db));
  // Cast satisfies GramIO's generic Storage<Data> structural contract:
  // wrapWithChatId returns a plain string-keyed interface that is a superset at runtime.
  return wrapWithChatId(storage) as ReturnType<typeof createSceneStorage>;
}

export function createScenesPlugin(
  db: DatabaseService,
  eventService: EventService,
  botToken: string,
  userComposer: UserResolverComposer,
  config: ConnectTelegramConfig,
  scopedStorage: ReturnType<typeof createSceneStorage>,
  gcalConfigured = false,
  prefsService?: NotificationPreferencesService,
  holidayService?: HolidayService,
  onEventCreated?: (userId: number, eventId: number) => Promise<void>,
  connectTelegramSceneDeps?: ConnectTelegramSceneDeps,
  locationVerification?: LocationVerificationService,
  previewCreatedEvents?: CreationPreviewNotifier,
) {
  const addEventScene = createAddEventScene(
    eventService,
    userComposer,
    db.actionLog,
    onEventCreated,
    locationVerification,
    previewCreatedEvents,
  );
  const editValueScene = createEditValueScene(eventService, userComposer, db.actionLog, locationVerification);
  const importScene = createImportScene(eventService, botToken, userComposer, db.actionLog, previewCreatedEvents);
  const timezoneScene = createTimezoneScene(db, userComposer);
  const onboardingScene = createOnboardingScene(
    db,
    userComposer,
    gcalConfigured,
    prefsService,
    holidayService,
    undefined,
    {
      invitationRepo: db.invitations,
      userRepo: db.users,
      eventService,
    },
  );
  const connectTelegramDeps = connectTelegramSceneDeps?.invitationService
    ? {
        eventRepo: db.events,
        userRepo: db.users,
        contactRepo: db.contacts,
        invitationService: connectTelegramSceneDeps.invitationService,
        sendAsConnectedUser: connectTelegramSceneDeps.sendAsConnectedUser,
        deepLinkService: connectTelegramSceneDeps.deepLinkService,
        botUsername: connectTelegramSceneDeps.botUsername,
      }
    : undefined;
  const connectTelegramScene = createConnectTelegramScene(
    db.telegramSessions,
    config,
    userComposer,
    connectTelegramDeps,
  );
  const allScenes = [addEventScene, editValueScene, importScene, timezoneScene, onboardingScene, connectTelegramScene];

  return {
    plugin: scenes(allScenes, { storage: scopedStorage }),
    storage: scopedStorage,
    scenes: { addEventScene, editValueScene, importScene, timezoneScene, onboardingScene, connectTelegramScene },
  };
}
