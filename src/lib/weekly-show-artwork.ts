import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createClient } from "@supabase/supabase-js";
import { formatInTimeZone, fromZonedTime, toZonedTime } from "date-fns-tz";
import { getShowsBetween, type UpcomingShow } from "@/lib/google-calendar";
import { createServerShowArtwork } from "@/lib/server-show-artwork";
import { artworkRadioShowFromCalendarTitle } from "@/lib/artwork-calendar-title.mjs";
import { removeSharingArtworkPlaceholder } from "@/lib/sharing-artwork-placeholder";
import { deleteDriveFile, getDriveWeekdayFolderIdForShowStart, routeImageToDrive, sanitizeFilename } from "@/lib/submission-routing";

const SCHEDULE_TZ = "Europe/Brussels";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function admin() {
  return createClient(required("NEXT_PUBLIC_SUPABASE_URL"), required("SUPABASE_SERVICE_ROLE_KEY"));
}

function r2() {
  return new S3Client({
    region: "auto", endpoint: `https://${required("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: required("R2_ACCESS_KEY_ID"), secretAccessKey: required("R2_SECRET_ACCESS_KEY") },
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
}

export function isWeeklyArtworkRunTime(now: Date) {
  return formatInTimeZone(now, SCHEDULE_TZ, "i") === "1";
}

export function getCurrentBrusselsWeek(now: Date) {
  const local = toZonedTime(now, SCHEDULE_TZ);
  local.setDate(local.getDate() - Number(formatInTimeZone(now, SCHEDULE_TZ, "i")) + 1);
  local.setHours(0, 0, 0, 0);
  const endLocal = new Date(local);
  endLocal.setDate(endLocal.getDate() + 7);
  return { start: fromZonedTime(local, SCHEDULE_TZ), end: fromZonedTime(endLocal, SCHEDULE_TZ) };
}

type Resident = {
  producerEmail: string; producerName: string; radioShow: string; city: string;
  picturePath: string | null; pictureUrl: string | null;
};

async function residentForShow(show: UpcomingShow): Promise<Resident | null> {
  const emails = (show.attendeeEmails || []).map((email) => email.toLowerCase());
  if (!emails.length) return null;
  const database = admin();
  const { data: profiles, error } = await database.from("profiles")
    .select("id,producer_email,full_name");
  if (error) throw error;
  const profile = profiles?.find((candidate) => emails.includes(String(candidate.producer_email || "").toLowerCase()));
  if (!profile?.id || !profile.producer_email) return null;
  const { data: membership, error: membershipError } = await database.from("resident_profile_memberships")
    .select("resident_profile_id").eq("profile_id", profile.id).maybeSingle();
  if (membershipError) throw membershipError;
  if (!membership?.resident_profile_id) return null;
  const { data: resident, error: residentError } = await database.from("resident_profiles")
    .select("producer_name,radio_show,city,profile_picture_path,source_profile_picture_url")
    .eq("id", membership.resident_profile_id).maybeSingle();
  if (residentError) throw residentError;
  if (!resident) return null;
  const producerName = resident.producer_name || profile.full_name || "Resident";
  const canonicalRadioShow = resident.radio_show || show.title;
  return {
    producerEmail: profile.producer_email.toLowerCase(), producerName,
    radioShow: artworkRadioShowFromCalendarTitle(producerName, canonicalRadioShow, show.title), city: resident.city || "Athens",
    picturePath: resident.profile_picture_path, pictureUrl: resident.source_profile_picture_url,
  };
}

async function profilePicture(resident: Resident) {
  if (resident.picturePath) {
    const { data, error } = await admin().storage.from("resident-profile-pictures").download(resident.picturePath);
    if (error || !data) throw new Error(error?.message || "Resident profile picture is unavailable.");
    return Buffer.from(await data.arrayBuffer());
  }
  if (!resident.pictureUrl) throw new Error("Resident profile picture is missing.");
  const response = await fetch(resident.pictureUrl, { cache: "no-store" });
  if (!response.ok) throw new Error(`Resident profile picture returned ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

async function processShow(show: UpcomingShow, options: { skipDrive: boolean; replacePlaceholders: boolean }) {
  const resident = await residentForShow(show);
  if (!resident) return { status: "skipped" as const, reason: "resident-not-found" };
  const database = admin();
  const { data: existingRows, error: existingError } = await database.from("submissions")
    .select("id,image_filename,sharing_placeholder")
    .ilike("producer_email", resident.producerEmail).eq("show_start_at", show.startsAt)
    .not("image_filename", "is", null);
  if (existingError) throw existingError;
  const actualArtworkExists = (existingRows || []).some((row) => row.image_filename && !row.sharing_placeholder);
  const placeholderExists = (existingRows || []).some((row) => row.image_filename && row.sharing_placeholder);
  if (actualArtworkExists) return { status: "skipped" as const, reason: "artwork-exists" };
  if (placeholderExists && !options.replacePlaceholders) {
    return { status: "skipped" as const, reason: "artwork-exists" };
  }
  if (placeholderExists) await removeSharingArtworkPlaceholder(resident.producerEmail, show.startsAt);

  const airingDate = formatInTimeZone(new Date(show.startsAt), "Europe/Athens", "yyyy-MM-dd");
  const theme = Array.from(show.id).reduce((value, character) => value + character.charCodeAt(0), 0) % 4;
  const bytes = await createServerShowArtwork(await profilePicture(resident), {
    producerName: resident.producerName, radioShow: resident.radioShow, city: resident.city,
    startsAt: show.startsAt, endsAt: show.endsAt || null,
  }, theme);
  const slug = resident.radioShow.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "show";
  const imageName = sanitizeFilename(`${slug}-artwork-${formatInTimeZone(new Date(show.startsAt), "Europe/Athens", "ddMMyy")}.jpg`);
  const objectKey = `covers/sharing-placeholders/${show.id}/${imageName}`;
  await r2().send(new PutObjectCommand({
    Bucket: required("R2_BUCKET_NAME"), Key: objectKey, Body: bytes, ContentType: "image/jpeg",
    CacheControl: "private, max-age=31536000, immutable",
  }));
  const drive = options.skipDrive
    ? { success: true, externalId: undefined, message: "Google Drive skipped for local manual run." }
    : await (async () => {
        const image = new File([new Uint8Array(bytes)], imageName, { type: "image/jpeg" });
        const folderId = await getDriveWeekdayFolderIdForShowStart(show.startsAt);
        return routeImageToDrive(image, folderId, undefined, imageName);
      })();
  if (!drive.success || (!options.skipDrive && !drive.externalId)) {
    await r2().send(new DeleteObjectCommand({ Bucket: required("R2_BUCKET_NAME"), Key: objectKey }));
    throw new Error(drive.message || "Google Drive did not return a file id.");
  }
  const { error: insertError } = await database.from("submissions").insert({
    producer_email: resident.producerEmail,
    title: show.title,
    audio_filename: "",
    image_filename: imageName,
    image_object_key: objectKey,
    show_start_at: show.startsAt,
    airing_date: airingDate,
    ftp_status: "failed",
    drive_status: options.skipDrive ? "failed" : "success",
    ftp_message: "Sharing-only calendar placeholder; not delivered to FTP.",
    drive_message: drive.message,
    mixcloud: "not ready",
    sharing_placeholder: true,
    calendar_event_id: show.id,
    sharing_placeholder_drive_file_id: drive.externalId || null,
  });
  if (insertError) {
    await Promise.allSettled([
      r2().send(new DeleteObjectCommand({ Bucket: required("R2_BUCKET_NAME"), Key: objectKey })),
      drive.externalId ? deleteDriveFile(drive.externalId) : Promise.resolve(),
    ]);
    throw insertError;
  }
  return { status: "generated" as const };
}

export async function generateWeeklyShowArtwork(
  now = new Date(),
  options = { skipDrive: false, replacePlaceholders: false },
) {
  const { start, end } = getCurrentBrusselsWeek(now);
  const shows = await getShowsBetween(start, end);
  const results: Array<{ showId: string; status: "generated" | "skipped" | "failed"; reason?: string }> = [];
  for (const show of shows) {
    try { results.push({ showId: show.id, ...(await processShow(show, options)) }); }
    catch (error) { results.push({ showId: show.id, status: "failed", reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { weekStart: start.toISOString(), weekEnd: end.toISOString(), results };
}
