import { calendar_v3, google } from "googleapis";
import { getReferenceNow } from "@/lib/reference-time";

export type UpcomingShow = {
  id: string;
  title: string;
  startsAt: string;
  endsAt?: string;
  attendeeEmails?: string[];
};

export type CancellableShow = UpcomingShow & {
  attendeeEmails: string[];
  status: string;
  recurringEventId: string | null;
  isSeriesMaster: boolean;
};

type ProducerShowSelection = {
  mostRecentPastShow: UpcomingShow | null;
  mostRecentFutureShow: UpcomingShow | null;
};

function toIsoDate(value: string) {
  const directMatch = value.match(/^(\d{4}-\d{2}-\d{2})/);
  if (directMatch) {
    return directMatch[1];
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString().slice(0, 10);
}

function getEndOfFutureWindowIso(referenceDate: Date) {
  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth();
  const endOfFutureWindow = new Date(year, month + 6, 0, 23, 59, 59, 999);
  return endOfFutureWindow.toISOString();
}

function getRequiredEnv(name: string) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getCalendarClient(scope = "https://www.googleapis.com/auth/calendar.readonly") {
  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(/\\n/g, "\n");
  const auth = new google.auth.JWT({ email: serviceAccountEmail, key: privateKey, scopes: [scope] });
  return { calendar: google.calendar({ version: "v3", auth }), calendarId: getRequiredEnv("GOOGLE_CALENDAR_ID") };
}

export async function getCalendarShowOccurrenceById(eventId: string): Promise<CancellableShow | null> {
  const { calendar, calendarId } = getCalendarClient();
  try {
    const { data: event } = await calendar.events.get({ calendarId, eventId });
    const show = mapCalendarEventToShow(event);
    return {
      ...show,
      attendeeEmails: show.attendeeEmails ?? [],
      status: event.status ?? "confirmed",
      recurringEventId: event.recurringEventId ?? null,
      isSeriesMaster: Array.isArray(event.recurrence) && event.recurrence.length > 0,
    };
  } catch (error: unknown) {
    const status = typeof error === "object" && error !== null && "code" in error
      ? Number((error as { code?: unknown }).code)
      : null;
    if (status === 404 || status === 410) return null;
    throw error;
  }
}

export async function deleteCalendarShowOccurrence(eventId: string): Promise<void> {
  const { calendar, calendarId } = getCalendarClient("https://www.googleapis.com/auth/calendar.events");
  await calendar.events.delete({ calendarId, eventId, sendUpdates: "all" });
}

type CalendarRenameSnapshot = {
  id: string;
  summary: string | null | undefined;
  description: string | null | undefined;
};

function renamedResidentEventTitle(title: string, currentResidentName: string, nextResidentName: string) {
  const separator = /\s+[-–—]\s+/.exec(title.trim());
  if (!separator) {
    return normalizeTitle(title) === normalizeTitle(currentResidentName)
      ? nextResidentName
      : `${nextResidentName} — ${title.trim()}`;
  }
  const showName = title.trim().slice(separator.index + separator[0].length).trim();
  return showName ? `${nextResidentName} — ${showName}` : nextResidentName;
}

function replaceSlug(value: string | null | undefined, currentSlug: string, nextSlug: string) {
  return value?.split(currentSlug).join(nextSlug) ?? value;
}

async function patchCalendarRename(snapshot: CalendarRenameSnapshot, summary: string, description: string | null | undefined) {
  const { calendar, calendarId } = getCalendarClient("https://www.googleapis.com/auth/calendar.events");
  await calendar.events.patch({
    calendarId,
    eventId: snapshot.id,
    sendUpdates: "none",
    requestBody: { summary, description },
  });
}

export async function renameFutureResidentCalendarEvents(params: {
  residentEmails: string[];
  currentSlug: string;
  currentResidentName: string;
  nextSlug: string;
  nextResidentName: string;
}): Promise<CalendarRenameSnapshot[]> {
  const { calendar, calendarId } = getCalendarClient("https://www.googleapis.com/auth/calendar.events");
  const emailSet = new Set(params.residentEmails.map((email) => email.trim().toLowerCase()).filter(Boolean));
  const snapshots: CalendarRenameSnapshot[] = [];
  let pageToken: string | undefined;

  do {
    const response = await calendar.events.list({
      calendarId,
      timeMin: new Date().toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 2500,
      pageToken,
    });
    for (const event of response.data.items || []) {
      const eventId = event.id;
      const title = event.summary?.trim();
      const belongsToResident = (event.attendees || []).some((attendee) => emailSet.has(attendee.email?.trim().toLowerCase() || ""));
      if (!eventId || !title || !belongsToResident || /^guest mix\b/i.test(title)) continue;
      snapshots.push({ id: eventId, summary: event.summary, description: event.description });
    }
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  const updated: CalendarRenameSnapshot[] = [];
  try {
    for (const snapshot of snapshots) {
      await patchCalendarRename(
        snapshot,
        renamedResidentEventTitle(snapshot.summary || "", params.currentResidentName, params.nextResidentName),
        replaceSlug(snapshot.description, params.currentSlug, params.nextSlug),
      );
      updated.push(snapshot);
    }
    return updated;
  } catch (error) {
    await restoreResidentCalendarEvents(updated);
    throw error;
  }
}

export async function restoreResidentCalendarEvents(snapshots: CalendarRenameSnapshot[]) {
  for (const snapshot of [...snapshots].reverse()) {
    try {
      await patchCalendarRename(snapshot, snapshot.summary || "Untitled show", snapshot.description);
    } catch (error) {
      console.error(`Failed to restore Calendar event ${snapshot.id}:`, error);
    }
  }
}

function normalizeTitle(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseShowStartToTime(show: UpcomingShow) {
  const parsed = new Date(show.startsAt);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

function mapCalendarEventToShow(event: calendar_v3.Schema$Event): UpcomingShow {
  const attendeeEmails = Array.isArray(event.attendees)
    ? event.attendees
        .filter((attendee) => !attendee.self)
        .map((attendee) => attendee.email)
        .filter((email: unknown): email is string => typeof email === "string" && email.trim().length > 0)
        .map((email: string) => email.toLowerCase())
    : [];

  return {
    id: event.id ?? `${event.summary ?? "event"}-${event.start?.dateTime ?? event.start?.date}`,
    title: event.summary || "Untitled show",
    startsAt: event.start?.dateTime || event.start?.date || "",
    endsAt: event.end?.dateTime || event.end?.date || undefined,
    attendeeEmails,
  };
}

export async function getUpcomingShowsByProducerEmail(
  producerEmail: string | string[],
): Promise<UpcomingShow[]> {
  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(
    /\\n/g,
    "\n",
  );
  const calendarId = getRequiredEnv("GOOGLE_CALENDAR_ID");

  const auth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  });

  const calendar = google.calendar({ version: "v3", auth });
  const now = getReferenceNow();
  const nowIso = now.toISOString();
  const endOfFutureWindowIso = getEndOfFutureWindowIso(now);

  const response = await calendar.events.list({
    calendarId,
    timeMin: nowIso,
    timeMax: endOfFutureWindowIso,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 250,
  });

  const items = response.data.items ?? [];

  const producerEmails = new Set(
    (Array.isArray(producerEmail) ? producerEmail : [producerEmail]).map((email) =>
      email.toLowerCase(),
    ),
  );
  const filtered = items.filter((event) => {
    const attendees = event.attendees ?? [];
    return attendees.some(
      (attendee) => producerEmails.has(attendee.email?.toLowerCase() || ""),
    );
  });

  return filtered.map((event) => ({
    id: event.id ?? `${event.summary ?? "event"}-${event.start?.dateTime ?? event.start?.date}`,
    title: event.summary || "Untitled show",
    startsAt: event.start?.dateTime || event.start?.date || "",
    endsAt: event.end?.dateTime || event.end?.date || undefined,
  }));
}

export async function getUpcomingShowsForAllProducers(): Promise<UpcomingShow[]> {
  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(
    /\\n/g,
    "\n",
  );
  const calendarId = getRequiredEnv("GOOGLE_CALENDAR_ID");

  const auth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  });

  const calendar = google.calendar({ version: "v3", auth });
  const now = getReferenceNow();
  const threeMonthsFromNow = new Date(now);
  threeMonthsFromNow.setMonth(threeMonthsFromNow.getMonth() + 3);
  const response = await calendar.events.list({
    calendarId,
    timeMin: now.toISOString(),
    timeMax: threeMonthsFromNow.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 500,
  });

  return (response.data.items ?? [])
    .filter((event) =>
      event.status !== "cancelled"
      && !/^guest mix\b/i.test((event.summary || "").trim()),
    )
    .map(mapCalendarEventToShow)
    .filter((show) => Boolean(show.startsAt));
}

export async function getShowsBetween(timeMin: Date, timeMax: Date): Promise<UpcomingShow[]> {
  const { calendar, calendarId } = getCalendarClient();
  const response = await calendar.events.list({
    calendarId,
    timeMin: timeMin.toISOString(),
    timeMax: timeMax.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 500,
  });
  return (response.data.items ?? [])
    .filter((event) => event.status !== "cancelled" && !/^guest mix\b/i.test((event.summary || "").trim()))
    .map(mapCalendarEventToShow)
    .filter((show) => Boolean(show.startsAt));
}

export async function findUpcomingShowStartByProducerAndTitle(
  producerEmail: string,
  submittedTitle: string,
): Promise<string | null> {
  const normalizedSubmittedTitle = normalizeTitle(submittedTitle);
  if (!normalizedSubmittedTitle) {
    return null;
  }

  const shows = await getUpcomingShowsByProducerEmail(producerEmail);

  const exactMatches = shows.filter(
    (show) => normalizeTitle(show.title) === normalizedSubmittedTitle,
  );

  if (exactMatches.length > 0) {
    return exactMatches[0].startsAt;
  }

  const looseMatches = shows.filter((show) => {
    const normalizedCalendarTitle = normalizeTitle(show.title);
    return (
      normalizedCalendarTitle.includes(normalizedSubmittedTitle) ||
      normalizedSubmittedTitle.includes(normalizedCalendarTitle)
    );
  });

  if (looseMatches.length > 0) {
    return looseMatches[0].startsAt;
  }

  return null;
}

export async function getNextUpcomingShowStartByProducerEmail(
  producerEmail: string | string[],
): Promise<string | null> {
  const shows = await getUpcomingShowsByProducerEmail(producerEmail);
  return shows[0]?.startsAt || null;
}

export async function getScheduledShowCountForDate(airingDateIso: string): Promise<number> {
  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(
    /\\n/g,
    "\n",
  );
  const calendarId = getRequiredEnv("GOOGLE_CALENDAR_ID");

  const auth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  });

  const calendar = google.calendar({ version: "v3", auth });

  const dayStart = `${airingDateIso}T00:00:00.000Z`;
  const dayEnd = `${airingDateIso}T23:59:59.999Z`;

  const response = await calendar.events.list({
    calendarId,
    timeMin: dayStart,
    timeMax: dayEnd,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 250,
  });

  const items = response.data.items ?? [];
  return items.filter((event) => {
    if (event.status === "cancelled") {
      return false;
    }

    const startValue = event.start?.dateTime || event.start?.date;
    if (!startValue) {
      return false;
    }

    return toIsoDate(startValue) === airingDateIso;
  }).length;
}

/**
 * Returns all calendar events (all producers) that start on a specific date.
 * `dateIso` should be in `YYYY-MM-DD` format (local Athens date).
 */
export async function getShowsForDate(dateIso: string): Promise<UpcomingShow[]> {
  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(
    /\\n/g,
    "\n",
  );
  const calendarId = getRequiredEnv("GOOGLE_CALENDAR_ID");

  const auth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  });

  const calendar = google.calendar({ version: "v3", auth });
  const dayStart = `${dateIso}T00:00:00.000Z`;
  const dayEnd = `${dateIso}T23:59:59.999Z`;

  const response = await calendar.events.list({
    calendarId,
    timeMin: dayStart,
    timeMax: dayEnd,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 250,
  });

  const items = response.data.items ?? [];
  return items
    .filter((event) => {
      if (event.status === "cancelled") return false;
      const startValue = event.start?.dateTime || event.start?.date;
      return Boolean(startValue);
    })
    .map(mapCalendarEventToShow);
}

export async function getScheduledShowCountsForMonth(
  monthIso: string,
): Promise<Record<string, number>> {
  const [yearStr, monthStr] = monthIso.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);

  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return {};
  }

  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(
    /\\n/g,
    "\n",
  );
  const calendarId = getRequiredEnv("GOOGLE_CALENDAR_ID");

  const auth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  });

  const calendar = google.calendar({ version: "v3", auth });
  const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0)).toISOString();
  const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999)).toISOString();

  const response = await calendar.events.list({
    calendarId,
    timeMin: monthStart,
    timeMax: monthEnd,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 500,
  });

  const items = response.data.items ?? [];
  return items.reduce<Record<string, number>>((acc, event) => {
    if (event.status === "cancelled") {
      return acc;
    }

    const startValue = event.start?.dateTime || event.start?.date;
    if (!startValue) {
      return acc;
    }

    const dateIso = toIsoDate(startValue);
    if (!dateIso || !dateIso.startsWith(`${monthIso}-`)) {
      return acc;
    }

    acc[dateIso] = (acc[dateIso] || 0) + 1;
    return acc;
  }, {});
}

export async function getMostRecentPastAndFutureShowsByProducerEmail(
  producerEmail: string | string[],
): Promise<ProducerShowSelection> {
  const serviceAccountEmail = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKey = getRequiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY").replace(
    /\\n/g,
    "\n",
  );
  const calendarId = getRequiredEnv("GOOGLE_CALENDAR_ID");

  const auth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  });

  const calendar = google.calendar({ version: "v3", auth });
  const now = getReferenceNow();
  const nowTime = now.getTime();
  const windowStart = new Date(now.getFullYear(), now.getMonth() - 3, 1, 0, 0, 0, 0).toISOString();
  const windowEnd = getEndOfFutureWindowIso(now);

  const response = await calendar.events.list({
    calendarId,
    timeMin: windowStart,
    timeMax: windowEnd,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 500,
  });

  const items = response.data.items ?? [];
  const producerEmails = new Set(
    (Array.isArray(producerEmail) ? producerEmail : [producerEmail]).map((email) =>
      email.toLowerCase(),
    ),
  );
  const shows = items
    .filter((event) => {
      const attendees = event.attendees ?? [];
      return attendees.some(
        (attendee) => producerEmails.has(attendee.email?.toLowerCase() || ""),
      );
    })
    .map(mapCalendarEventToShow)
    .filter((show) => Boolean(show.startsAt));

  const pastShows = shows.filter((show) => {
    const startTime = parseShowStartToTime(show);
    return startTime !== null && startTime < nowTime;
  });

  const futureShows = shows.filter((show) => {
    const startTime = parseShowStartToTime(show);
    return startTime !== null && startTime >= nowTime;
  });

  return {
    mostRecentPastShow: pastShows.length > 0 ? pastShows[pastShows.length - 1] : null,
    mostRecentFutureShow: futureShows.length > 0 ? futureShows[0] : null,
  };
}
