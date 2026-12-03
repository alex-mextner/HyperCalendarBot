import type { SharingSettingsRepository } from '../../database/repositories/sharing-settings.repository';
import type { Visibility } from '../../database/types';

export class PrivacyService {
  constructor(private settingsRepo: SharingSettingsRepository) {}

  resolveVisibility(userId: number, eventId: number, parentEventId?: number | null): Visibility {
    const eventOverride = this.settingsRepo.getEventVisibility(eventId);
    if (eventOverride) return eventOverride;

    if (parentEventId !== undefined && parentEventId !== null) {
      const parentOverride = this.settingsRepo.getEventVisibility(parentEventId);
      if (parentOverride) return parentOverride;
    }

    const settings = this.settingsRepo.get(userId);
    return settings?.default_visibility ?? 'full';
  }

  canViewEvent(userId: number, eventId: number): boolean {
    return this.resolveVisibility(userId, eventId) !== 'private';
  }

  isFreeBusyOnly(userId: number, eventId: number): boolean {
    return this.resolveVisibility(userId, eventId) === 'free_busy';
  }
}
