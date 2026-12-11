import { formatInTimeZone } from "date-fns-tz";
import { isAlreadyMissingCentovaTrack } from "@/lib/centova-cleanup.mjs";
import { retryWithBackoff } from "@/lib/retry-with-backoff.mjs";

function getRequiredEnv(name: string) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export type CentovaPlaylistUpdateResult = {
  success: boolean;
  message: string;
};

type CentovaPlaylist = {
  id: number | string;
  title: string;
  type: string;
  scheduled_datetime?: string;
  scheduled_repeat?: string;
  scheduled_weekdays?: string;
  scheduled_monthdays?: string;
  scheduled_style?: string;
  scheduled_interruptible?: number | string;
  scheduled_duration?: number | string;
  interval_type?: string;
  interval_length?: number | string;
  interval_style?: string;
  general_weight?: number | string;
  general_order?: string;
  general_starttime?: string;
  general_endtime?: string;
  status?: string;
};

export type ScheduledCentovaPlaylist = Pick<CentovaPlaylist, "id" | "title" | "scheduled_datetime">;

function getCentovaBaseUrl() {
  const apiUrl = getRequiredEnv("CENTOVA_API_URL");
  return apiUrl.replace(/\/api\.php(?:\?.*)?$/, "");
}

async function parseCentovaJsonResponse(response: Response) {
  const data = await response.json();
  if (data.type !== "success") {
    throw new Error(data.response?.message || "Centova request failed");
  }
  return data;
}

function toCookieHeader(response: Response) {
  const headerBag = response.headers as Headers & {
    getSetCookie?: () => string[];
  };

  const rawCookies = typeof headerBag.getSetCookie === "function"
    ? headerBag.getSetCookie()
    : [response.headers.get("set-cookie")].filter((value): value is string => Boolean(value));

  return rawCookies
    .flatMap((value) => value.split(/, (?=[^;]+?=)/g))
    .map((value) => value.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function loginToCentovaSession() {
  const baseUrl = getCentovaBaseUrl();
  const username = getRequiredEnv("CENTOVA_USERNAME");
  const password = getRequiredEnv("CENTOVA_PASSWORD");

  const body = new URLSearchParams({
    username,
    password,
    login: "Login",
  });

  const response = await fetch(`${baseUrl}/login/index.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    redirect: "manual",
  });

  const cookieHeader = toCookieHeader(response);
  if (!cookieHeader) {
    throw new Error("Failed to establish Centova session.");
  }

  return {
    baseUrl,
    cookieHeader,
  };
}

async function listCentovaPlaylists(): Promise<CentovaPlaylist[]> {
  const apiUrl = getRequiredEnv("CENTOVA_API_URL");
  const username = getRequiredEnv("CENTOVA_USERNAME");
  const password = getRequiredEnv("CENTOVA_PASSWORD");

  const params = new URLSearchParams({
    xm: "server.playlist",
    f: "json",
    "a[username]": username,
    "a[password]": password,
    "a[action]": "list",
  });

  const response = await fetch(`${apiUrl}?${params.toString()}`, {
    method: "POST",
  });

  const data = await parseCentovaJsonResponse(response);
  return Array.isArray(data.response?.data) ? data.response.data : [];
}

function parseTimeComponents(value?: string) {
  const [hourRaw = "00", minuteRaw = "00"] = (value || "00:00:00").split(":");
  const hour24 = Number(hourRaw);
  const minute = Number(minuteRaw);
  const isPm = hour24 >= 12;
  const normalizedHour = hour24 % 12 || 12;

  return {
    hour: String(normalizedHour),
    minute: String(minute),
    ampm: isPm ? "1" : "0",
  };
}

function normalizePlaylistStatus(status?: string) {
  return status === "disabled" ? "disabled" : "enabled";
}

function scheduledPlaylistForm(title: string, scheduledDatetime: string) {
  const [datePart, timePart] = scheduledDatetime.split(" ");
  const [year, month, day] = datePart.split("-");
  const scheduledTime = parseTimeComponents(timePart);

  return new URLSearchParams({
    "playlist[title]": title,
    "playlist[status]": "enabled",
    "playlist[type]": "scheduled",
    "playlist[general_order]": "sequential",
    "playlist[general_weight]": "1",
    general_starttime_hour: "12",
    general_starttime_min: "0",
    general_starttime_ampm: "0",
    general_endtime_hour: "12",
    general_endtime_min: "0",
    general_endtime_ampm: "0",
    scheduled_date_month: String(Number(month)),
    scheduled_date_day: String(Number(day)),
    scheduled_date_year: year,
    tmp_scheduled_datetime: scheduledDatetime,
    scheduled_time_hour: scheduledTime.hour,
    scheduled_time_min: scheduledTime.minute,
    scheduled_time_ampm: scheduledTime.ampm,
    "playlist[scheduled_repeat]": "never",
    "playlist[scheduled_monthdays]": "date",
    "playlist[scheduled_style]": "sequential",
    "playlist[scheduled_interruptible]": "0",
    "playlist[scheduled_duration]": "0",
    "playlist[interval_length]": "20",
    "playlist[interval_type]": "songs",
    "playlist[interval_style]": "onerandom",
  });
}

function toAthensDateTime(showStartAt: string) {
  const showDate = new Date(showStartAt);
  if (Number.isNaN(showDate.getTime())) {
    throw new Error(`Invalid show start date: ${showStartAt}`);
  }
  return formatInTimeZone(showDate, "Europe/Athens", "yyyy-MM-dd HH:mm:ss");
}

async function createScheduledCentovaPlaylist(title: string, scheduledDatetime: string) {
  const { baseUrl, cookieHeader } = await loginToCentovaSession();
  const body = scheduledPlaylistForm(title, scheduledDatetime);
  body.set("update", "Save");

  const response = await fetch(`${baseUrl}/client/index.php?page=playlists&action=add`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHeader,
    },
    body: body.toString(),
    redirect: "manual",
  });
  if (!response.ok && response.status !== 302) {
    throw new Error(`Centova playlist creation failed with status ${response.status}.`);
  }
}

async function updateCentovaPlaylistSchedule(
  playlist: CentovaPlaylist,
  scheduledDatetime: string,
  title = playlist.title,
): Promise<void> {
  const { baseUrl, cookieHeader } = await loginToCentovaSession();
  const [datePart, timePart] = scheduledDatetime.split(" ");
  const [year, month, day] = datePart.split("-");
  const scheduledTime = parseTimeComponents(timePart);
  const generalStart = parseTimeComponents(playlist.general_starttime);
  const generalEnd = parseTimeComponents(playlist.general_endtime);

  const body = new URLSearchParams({
    "playlist[title]": title,
    "playlist[status]": normalizePlaylistStatus(playlist.status),
    "playlist[type]": playlist.type || "scheduled",
    "playlist[general_order]": playlist.general_order || "sequential",
    "playlist[general_weight]": String(playlist.general_weight ?? 1),
    general_starttime_hour: generalStart.hour,
    general_starttime_min: generalStart.minute,
    general_starttime_ampm: generalStart.ampm,
    general_endtime_hour: generalEnd.hour,
    general_endtime_min: generalEnd.minute,
    general_endtime_ampm: generalEnd.ampm,
    scheduled_date_month: String(Number(month)),
    scheduled_date_day: String(Number(day)),
    scheduled_date_year: year,
    tmp_scheduled_datetime: scheduledDatetime,
    scheduled_time_hour: scheduledTime.hour,
    scheduled_time_min: scheduledTime.minute,
    scheduled_time_ampm: scheduledTime.ampm,
    "playlist[scheduled_repeat]": playlist.scheduled_repeat || "never",
    "playlist[scheduled_monthdays]": playlist.scheduled_monthdays || "date",
    "playlist[scheduled_style]": playlist.scheduled_style || "sequential",
    "playlist[scheduled_interruptible]": String(playlist.scheduled_interruptible ?? 0),
    "playlist[scheduled_duration]": String(playlist.scheduled_duration ?? 0),
    "playlist[interval_length]": String(playlist.interval_length ?? 20),
    "playlist[interval_type]": playlist.interval_type || "songs",
    "playlist[interval_style]": playlist.interval_style || "onerandom",
    update: "Save",
  });

  if (playlist.scheduled_repeat === "weekly" && playlist.scheduled_weekdays) {
    for (const weekday of playlist.scheduled_weekdays.split(",").map((value) => value.trim()).filter(Boolean)) {
      body.append("playlist[scheduled_weekdays][]", weekday);
    }
  }

  const response = await fetch(
    `${baseUrl}/client/index.php?page=playlists&action=edit&id=${playlist.id}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader,
      },
      body: body.toString(),
      redirect: "manual",
    },
  );

  if (!response.ok && response.status !== 302) {
    throw new Error(`Centova schedule update failed with status ${response.status}.`);
  }
}

export async function renameCentovaPlaylist(currentName: string, nextName: string): Promise<void> {
  if (currentName === nextName) return;
  const playlists = await listCentovaPlaylists();
  const current = playlists.find((playlist) => playlist.title.trim().toLowerCase() === currentName.trim().toLowerCase());
  if (!current) throw new Error(`Centova playlist "${currentName}" was not found.`);
  if (playlists.some((playlist) => playlist.title.trim().toLowerCase() === nextName.trim().toLowerCase())) {
    throw new Error(`Centova playlist "${nextName}" already exists.`);
  }
  if (!current.scheduled_datetime) {
    throw new Error(`Centova playlist "${currentName}" has no schedule to preserve during rename.`);
  }
  await updateCentovaPlaylistSchedule(current, current.scheduled_datetime, nextName);
}

export async function getCentovaPlaylistByName(
  playlistName: string,
): Promise<{ id: string; title: string } | null> {

  try {
    const playlists = await listCentovaPlaylists();
    const playlist = playlists.find(
      (item) => item.title.toLowerCase().trim() === playlistName.toLowerCase().trim(),
    );

    return playlist
      ? { id: String(playlist.id), title: playlist.title }
      : null;
  } catch (error) {
    console.error("Error fetching Centova playlists:", error);
    return null;
  }
}

export async function addAudioToPlaylist(
  playlistName: string,
  audioFilename: string,
  producerFolderName: string,
): Promise<CentovaPlaylistUpdateResult> {
  const apiUrl = getRequiredEnv("CENTOVA_API_URL");
  const username = getRequiredEnv("CENTOVA_USERNAME");
  const password = getRequiredEnv("CENTOVA_PASSWORD");

  try {
    const params = new URLSearchParams({
      xm: "server.reindex",
      f: "json",
      "a[username]": username,
      "a[password]": password,
      "a[updateall]": "0",
      "a[clearcache]": "0",
    });

    const response = await fetch(`${apiUrl}?${params.toString()}`, {
      method: "POST",
    });

    await parseCentovaJsonResponse(response);

    const trackPathCandidates = [
      `${producerFolderName}/${audioFilename}`,
      audioFilename,
    ].filter((value, index, array) => array.indexOf(value) === index);

    return await retryWithBackoff(async (attempt: number) => {
      let lastError = "No matching tracks found";
      for (const trackPath of trackPathCandidates) {
        const addParams = new URLSearchParams({
          xm: "server.playlist",
          f: "json",
          "a[username]": username,
          "a[password]": password,
          "a[action]": "add",
          "a[playlistname]": playlistName,
          "a[trackpath]": trackPath,
        });

        const addResponse = await fetch(`${apiUrl}?${addParams.toString()}`, {
          method: "POST",
        });
        const addData = await addResponse.json();

        if (addData.type === "success") {
          return {
            success: true,
            message: `Imported and added ${audioFilename} to playlist ${playlistName} on attempt ${attempt} (trackpath: ${trackPath})`,
          };
        }

        lastError = addData.response?.message || "Failed to add track to playlist";
      }

      return {
        success: false,
        message: `Reindex completed but track add attempt ${attempt} failed for ${audioFilename}: ${lastError}`,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return {
      success: false,
      message: `Failed to add audio to playlist: ${message}`,
    };
  }
}

async function removePreviousAudioFromPlaylist(
  playlistName: string,
  previousAudioFilenames: string[],
): Promise<CentovaPlaylistUpdateResult> {
  if (previousAudioFilenames.length === 0) {
    return { success: true, message: "No previous playlist tracks required removal." };
  }

  const apiUrl = getRequiredEnv("CENTOVA_API_URL");
  const username = getRequiredEnv("CENTOVA_USERNAME");
  const password = getRequiredEnv("CENTOVA_PASSWORD");
  const uniqueFilenames = Array.from(new Set(previousAudioFilenames.filter(Boolean)));

  for (const filename of uniqueFilenames) {
    const params = new URLSearchParams({
      xm: "server.playlist",
      f: "json",
      "a[username]": username,
      "a[password]": password,
      "a[action]": "remove",
      "a[playlistname]": playlistName,
      "a[trackpath]": filename,
    });
    const response = await fetch(`${apiUrl}?${params.toString()}`, { method: "POST" });

    try {
      await parseCentovaJsonResponse(response);
    } catch (error) {
      if (isAlreadyMissingCentovaTrack(error)) {
        continue;
      }

      return {
        success: false,
        message: `New audio was attached, but previous track ${filename} could not be removed: ${error instanceof Error ? error.message : "Unknown error"}`,
      };
    }
  }

  return {
    success: true,
    message: `Removed ${uniqueFilenames.length} previous track${uniqueFilenames.length === 1 ? "" : "s"} after attaching the replacement.`,
  };
}

export async function schedulePlaylist(
  playlistId: string,
  showStartAt: string,
): Promise<CentovaPlaylistUpdateResult> {
  try {
    const athensDateTime = toAthensDateTime(showStartAt);
    const playlists = await listCentovaPlaylists();
    const playlist = playlists.find((entry) => String(entry.id) === String(playlistId));
    if (!playlist) {
      return {
        success: false,
        message: `Playlist ${playlistId} not found in Centova.`,
      };
    }

    await updateCentovaPlaylistSchedule(playlist, athensDateTime);

    return {
      success: true,
      message: `Scheduled playlist ${playlistId} for ${athensDateTime} Athens time`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return {
      success: false,
      message: `Failed to schedule playlist: ${message}`,
    };
  }
}

export async function ensureScheduledCentovaPlaylist(
  playlistName: string,
  showStartAt: string,
): Promise<CentovaPlaylistUpdateResult> {
  try {
    const scheduledDatetime = toAthensDateTime(showStartAt);
    let playlists = await listCentovaPlaylists();
    let playlist = playlists.find(
      (entry) => entry.title.toLowerCase().trim() === playlistName.toLowerCase().trim(),
    );

    if (!playlist) {
      await createScheduledCentovaPlaylist(playlistName, scheduledDatetime);
      playlists = await listCentovaPlaylists();
      playlist = playlists.find(
        (entry) => entry.title.toLowerCase().trim() === playlistName.toLowerCase().trim(),
      );
      if (!playlist) {
        throw new Error(`Centova did not return playlist "${playlistName}" after creation.`);
      }
    }

    await updateCentovaPlaylistSchedule({ ...playlist, type: "scheduled" }, scheduledDatetime);
    return {
      success: true,
      message: `Centova playlist "${playlist.title}" is scheduled for ${scheduledDatetime} Athens time.`,
    };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error
        ? `Failed to ensure Centova playlist "${playlistName}": ${error.message}`
        : `Failed to ensure Centova playlist "${playlistName}".`,
    };
  }
}

/**
 * Returns all Centova playlists whose scheduled_datetime falls on `dateIso` (Athens time).
 * `dateIso` is in `YYYY-MM-DD` format. Centova stores scheduled_datetime as
 * `YYYY-MM-DD HH:mm:ss` in Athens time.
 */
export async function getPlaylistsScheduledForDate(
  dateIso: string,
): Promise<CentovaPlaylist[]> {
  const playlists = await listCentovaPlaylists();
  return playlists.filter(
    (p) => typeof p.scheduled_datetime === "string" && p.scheduled_datetime.startsWith(dateIso),
  );
}

export async function getScheduledCentovaPlaylists(): Promise<ScheduledCentovaPlaylist[]> {
  const playlists = await listCentovaPlaylists();
  return playlists
    .filter((p) => typeof p.scheduled_datetime === "string" && p.scheduled_datetime.trim().length > 0)
    .map((p) => ({
      id: p.id,
      title: p.title,
      scheduled_datetime: p.scheduled_datetime,
    }));
}

export async function updateShowPlaylist(
  playlistName: string,
  audioFilename: string,
  showStartAt: string,
  producerFolderName = playlistName,
  previousAudioFilenames: string[] = [],
): Promise<CentovaPlaylistUpdateResult> {
  try {
    const playlist = await getCentovaPlaylistByName(playlistName);
    if (!playlist) {
      return {
        success: false,
        message: `Could not find Centova playlist matching "${playlistName}"`,
      };
    }

    // Add audio to playlist
    const addResult = await addAudioToPlaylist(playlist.title, audioFilename, producerFolderName);
    if (!addResult.success) {
      return addResult;
    }

    // Keep the existing programme intact until Centova confirms that the new
    // track is indexed and attached. This avoids emptying a working playlist
    // during a transient media-library delay.
    const cleanupResult = await removePreviousAudioFromPlaylist(
      playlist.title,
      previousAudioFilenames.filter((filename) => filename !== audioFilename),
    );
    if (!cleanupResult.success) {
      return cleanupResult;
    }

    // Schedule the playlist for the show time
    const scheduleResult = await schedulePlaylist(playlist.id, showStartAt);
    if (!scheduleResult.success) {
      return scheduleResult;
    }

    return {
      success: true,
      message: `Updated Centova playlist "${playlist.title}" with ${audioFilename}, cleaned previous tracks, and scheduled it for the show time`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return {
      success: false,
      message: `Failed to update Centova playlist: ${message}`,
    };
  }
}
