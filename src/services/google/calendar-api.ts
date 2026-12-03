// src/services/google/calendar-api.ts

import type { OAuth2Client } from 'google-auth-library';
import { type calendar_v3, google } from 'googleapis';
import { syncLogger } from '../../utils/logger.ts';
import { listBotEventCopies } from './bot-event-copies.ts';

export interface CalendarInfo {
  google_calendar_id: string;
  calendar_name: string;
  color: string | null;
  is_primary: boolean;
  access_role: 'owner' | 'writer' | 'reader' | 'freeBusyReader';
}

export interface EventListResult {
  events: calendar_v3.Schema$Event[];
  nextSyncToken: string | null;
  nextPageToken: string | null;
}

/**
 * Google's definitive answer that an event does not exist (any more): HTTP 404 or 410. googleapis
 * puts the HTTP status in a numeric `code`; a timeout or a dropped connection has a string code and
 * says nothing about the event.
 */
export function googleGoneStatus(err: unknown): 404 | 410 | null {
  if (typeof err !== 'object' || err === null || !('code' in err)) return null;
  return err.code === 404 || err.code === 410 ? err.code : null;
}

/** Identity is the original start, never the moved start returned in event.start. */
function matchesOriginalOccurrence(
  event: calendar_v3.Schema$Event,
  eventId: string,
  originalStart: string,
  allDay: boolean,
): boolean {
  if (event.recurringEventId !== eventId) return false;
  const original = event.originalStartTime;
  return allDay
    ? original?.date === originalStart.slice(0, 10)
    : Date.parse(original?.dateTime ?? '') === Date.parse(originalStart);
}

export class GoogleCalendarApi {
  private api: calendar_v3.Calendar;

  constructor(auth: OAuth2Client) {
    this.api = google.calendar({ version: 'v3', auth });
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const res = await this.api.calendarList.list();
    return (res.data.items ?? []).map((cal) => ({
      google_calendar_id: cal.id!,
      calendar_name: cal.summary ?? 'Untitled',
      color: cal.backgroundColor ?? null,
      is_primary: cal.primary ?? false,
      access_role: (cal.accessRole ?? 'reader') as CalendarInfo['access_role'],
    }));
  }

  async listEvents(
    calendarId: string,
    opts: { syncToken?: string; pageToken?: string; timeMin?: string; maxResults?: number },
  ): Promise<EventListResult> {
    const res = await this.api.events.list({
      calendarId,
      singleEvents: false,
      maxResults: opts.maxResults ?? 250,
      syncToken: opts.syncToken,
      pageToken: opts.pageToken,
      timeMin: opts.timeMin,
    });
    return {
      events: res.data.items ?? [],
      nextSyncToken: res.data.nextSyncToken ?? null,
      nextPageToken: res.data.nextPageToken ?? null,
    };
  }

  /** Every live copy of one bot event in a calendar, all result pages (see `listBotEventCopies`). */
  async findBotEventCopies(calendarId: string, botEventId: number): Promise<calendar_v3.Schema$Event[]> {
    return listBotEventCopies(async (query) => (await this.api.events.list(query)).data, calendarId, botEventId);
  }

  async insertEvent(calendarId: string, event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event> {
    const res = await this.api.events.insert({ calendarId, requestBody: event });
    return res.data;
  }

  /** Resolve by original identity, including an instance moved outside its original date window. */
  async getOccurrence(
    calendarId: string,
    eventId: string,
    originalStart: string,
    allDay = false,
  ): Promise<calendar_v3.Schema$Event | null> {
    const matches: calendar_v3.Schema$Event[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.api.events.instances({
        calendarId,
        eventId,
        originalStart: allDay ? originalStart.slice(0, 10) : originalStart,
        showDeleted: true,
        maxResults: 250,
        pageToken,
      });
      for (const event of res.data.items ?? []) {
        if (matchesOriginalOccurrence(event, eventId, originalStart, allDay)) matches.push(event);
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    if (matches.length > 1) throw new Error('Google returned ambiguous recurrence instance identity');
    return matches[0] ?? null;
  }

  async updateEvent(
    calendarId: string,
    eventId: string,
    event: calendar_v3.Schema$Event,
    etag?: string,
  ): Promise<calendar_v3.Schema$Event> {
    const res = await this.api.events.update(
      { calendarId, eventId, requestBody: event },
      etag ? { headers: { 'If-Match': etag } } : undefined,
    );
    return res.data;
  }

  async deleteEvent(calendarId: string, eventId: string): Promise<void> {
    await this.api.events.delete({ calendarId, eventId });
  }

  async getEvent(calendarId: string, eventId: string): Promise<calendar_v3.Schema$Event> {
    const res = await this.api.events.get({ calendarId, eventId });
    return res.data;
  }

  async watchEvents(
    calendarId: string,
    channelId: string,
    webhookUrl: string,
    expirationMs: number,
    token: string,
  ): Promise<{ resourceId: string; expiration: string; token: string }> {
    const res = await this.api.events.watch({
      calendarId,
      requestBody: {
        id: channelId,
        type: 'web_hook',
        address: webhookUrl,
        expiration: String(expirationMs),
        token,
      },
    });
    return {
      resourceId: res.data.resourceId!,
      expiration: new Date(Number(res.data.expiration)).toISOString(),
      token,
    };
  }

  async stopChannel(channelId: string, resourceId: string): Promise<void> {
    try {
      await this.api.channels.stop({
        requestBody: { id: channelId, resourceId },
      });
    } catch (err) {
      syncLogger.warn({ channelId, err: err }, 'Failed to stop watch channel (may be expired)');
    }
  }
}
