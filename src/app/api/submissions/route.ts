import { NextResponse } from "next/server";
import { MIXCLOUD_DESCRIPTION_MAX_LENGTH } from "@/lib/submission-limits.mjs";
import { createClient } from "@/lib/supabase/server";
import {
  claimEpisodeMedia,
  finalizeEpisodeMedia,
  getDriveWeekdayFolderIdForShowStart,
  persistSubmissionStatus,
  routeAudioStreamToFtp,
  routeCoverToFtp,
  routeDescriptionToFtp,
  routeImageToDrive,
  routeTextToDrive,
  saveEpisodeMetadata,
  validateSubmission,
  sanitizeFilename,
} from "@/lib/submission-routing";
import {
  getUpcomingShowsByProducerEmail,
  getNextUpcomingShowStartByProducerEmail,
} from "@/lib/google-calendar";
import { updateShowPlaylist } from "@/lib/centova-api";
import { sendAudioConfirmationEmail, sendCoverConfirmationEmail } from "@/lib/email";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { Readable } from "stream";
import { getReferenceNow } from "@/lib/reference-time";
import { getProducerCalendarEmails, getProducerEmail } from "@/lib/producer-identity";
import { removeSharingArtworkPlaceholder } from "@/lib/sharing-artwork-placeholder";
import { revokeReminderAccess } from "@/lib/show-reminders";
import {
  assertOwnedStagingObjectKey,
  assertStagingObjectMatchesFilename,
  createSafeAudioFilename,
  createSafeImageFilename,
  validateUploadSize,
} from "@/lib/upload-security";
import { writeUploadSecurityEvent } from "@/lib/upload-security-audit";
import { randomUUID } from "crypto";
import { canonicalAudioFilename } from "@/lib/audio-filename.mjs";

export const runtime = "nodejs";
export const maxDuration = 300;

// ---------------------------------------------------------------------------
// R2 client (server-side download of staged files)
// ---------------------------------------------------------------------------

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

async function downloadFromR2(
  objectKey: string,
  contentType: string,
  filename: string,
): Promise<File> {
  const command = new GetObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: objectKey,
  });
  const response = await r2.send(command);
  if (!response.Body) {
    throw new Error(`R2 object not found: ${objectKey}`);
  }
  const stream = response.Body as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const buffer = Buffer.concat(chunks);
  return new File([buffer], filename, { type: contentType });
}

async function getR2ObjectStream(objectKey: string): Promise<Readable> {
  const command = new GetObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: objectKey,
  });
  const response = await r2.send(command);
  if (!response.Body) {
    throw new Error(`R2 object not found: ${objectKey}`);
  }
  return response.Body as Readable;
}

async function deleteStagedObject(objectKey: string) {
  await r2.send(new DeleteObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: objectKey,
  }));
}

async function retainCoverInR2(
  stagedObjectKey: string,
  userId: string,
  airingDate: string | null,
  image: File,
  existingObjectKey?: string | null,
  artworkTheme?: string | null,
) {
  const objectName = stagedObjectKey.split("/").pop();
  if (!objectName) throw new Error("Staged cover key has no object name.");

  const retainedObjectKey = existingObjectKey
    || `covers/${userId}/${airingDate || "undated"}/${objectName}`;
  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: retainedObjectKey,
    Body: Buffer.from(await image.arrayBuffer()),
    ContentType: image.type || "application/octet-stream",
    CacheControl: "private, max-age=31536000, immutable",
    Metadata: artworkTheme ? { "artwork-theme": artworkTheme } : undefined,
  }));
  await r2.send(new DeleteObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: stagedObjectKey,
  }));
  return retainedObjectKey;
}

async function retainArtworkSourceInR2(
  stagedObjectKey: string,
  retainedCoverObjectKey: string,
  source: File,
) {
  const retainedSourceObjectKey = `${retainedCoverObjectKey}.source`;
  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: retainedSourceObjectKey,
    Body: Buffer.from(await source.arrayBuffer()),
    ContentType: source.type || "application/octet-stream",
    CacheControl: "private, max-age=31536000, immutable",
  }));
  await deleteStagedObject(stagedObjectKey);
  return retainedSourceObjectKey;
}

async function validateStagedObject(
  objectKey: string,
  userId: string,
  field: "audio" | "image",
  filename: string,
  expectedContentType: string,
): Promise<{ contentLength: number; eTag: string | null }> {
  assertOwnedStagingObjectKey(objectKey, userId, field);
  assertStagingObjectMatchesFilename(objectKey, filename);

  const response = await r2.send(
    new HeadObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME!,
      Key: objectKey,
    }),
  );

  const contentLength = response.ContentLength;
  if (typeof contentLength !== "number") {
    throw new Error("Staged upload has no recorded file size.");
  }
  validateUploadSize(field, contentLength);

  const storedContentType = response.ContentType?.toLowerCase() || "";
  if (storedContentType !== expectedContentType.toLowerCase()) {
    throw new Error("Staged upload content type does not match the approved upload.");
  }

  return { contentLength, eTag: response.ETag ?? null };
}

// ---------------------------------------------------------------------------
// Helpers (unchanged)
// ---------------------------------------------------------------------------

function parseSubmittedTags(value: unknown) {
  if (!value || typeof value !== "string") {
    return [] as string[];
  }

  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => Boolean(item));
    }
  } catch {}

  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => Boolean(item));
}

function buildDescriptionFileContent(description: string, tags: string[]) {
  const parts: string[] = [];
  const trimmedDescription = description.trim();

  if (trimmedDescription) {
    parts.push(trimmedDescription);
  }

  if (tags.length > 0) {
    const tagsBlock = `Tags: ${tags.join(", ")}`;
    parts.push(tagsBlock);
  }

  return parts.join("\n\n").trim();
}

function formatShowDateDdMmYy(showStart: string) {
  const directMatch = showStart.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (directMatch) {
    const [, year, month, day] = directMatch;
    return `${day}${month}${year.slice(-2)}`;
  }

  const parsed = new Date(showStart);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Could not parse show date for cover image filename.");
  }

  const day = String(parsed.getDate()).padStart(2, "0");
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const year = String(parsed.getFullYear()).slice(-2);
  return `${day}${month}${year}`;
}

function applyShowDateSuffixToFilename(filename: string, showStart: string, fallbackBase: string) {
  const suffix = formatShowDateDdMmYy(showStart);
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf(".");

  if (lastDot > 0) {
    const base = trimmed.slice(0, lastDot);
    const extension = trimmed.slice(lastDot);
    return `${base}-${suffix}${extension}`;
  }

  const base = trimmed || fallbackBase;
  return `${base}-${suffix}`;
}

function isValidShowStart(value: string) {
  return !Number.isNaN(new Date(value).getTime());
}

function isUpcomingShowStart(value: string | null) {
  if (!value) {
    return false;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }

  return parsed.getTime() >= getReferenceNow().getTime();
}

function buildCoverFilenamePrefix(producerName: string, showStart: string) {
  const safeProducer = producerName
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  const producerPart = safeProducer || "producer";
  const datePart = formatShowDateDdMmYy(showStart);
  return `${producerPart}-${datePart}`;
}

function buildDescriptionDriveFilename(producerName: string, showStart: string) {
  const safeProducer = producerName
    .trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .trim();
  const producerPart = safeProducer || "Producer";
  return `${producerPart} - ${formatShowDateDdMmYy(showStart)}.txt`;
}

function toAiringDateIso(showStart: string | null) {
  if (!showStart) {
    return null;
  }

  const directMatch = showStart.match(/^(\d{4}-\d{2}-\d{2})/);
  if (directMatch) {
    return directMatch[1];
  }

  const parsed = new Date(showStart);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString().slice(0, 10);
}

function getDefaultFullNameFromUser(user: {
  email: string;
  user_metadata?: Record<string, unknown>;
}) {
  const fromMetadata = user.user_metadata?.full_name;
  if (typeof fromMetadata === "string" && fromMetadata.trim()) {
    return fromMetadata.trim();
  }

  const localPart = user.email.split("@")[0]?.trim();
  return localPart || "Producer";
}

async function getProducerFolderNameFromProfilesTable(user: {
  id: string;
  email: string;
  user_metadata?: Record<string, unknown>;
}) {
  const supabase = await createClient();
  const normalizedEmail = getProducerEmail(user);

  const fallbackFullName = getDefaultFullNameFromUser(user);

  // Resolve the canonical email first. An authorized secondary login must use
  // the primary producer profile instead of rewriting its own legacy profile
  // to the same email (which would violate the unique producer_email key).
  const { data: byEmail, error: byEmailError } = await supabase
    .from("profiles")
    .select("id, full_name, ftp_folder_name, centova_playlist_name")
    .ilike("producer_email", normalizedEmail)
    .maybeSingle();

  if (byEmailError) {
    throw new Error(`Failed to read producer profile by email: ${byEmailError.message}`);
  }

  if (byEmail) {
    const fullName = byEmail.full_name;
    if (typeof fullName === "string" && fullName.trim()) {
      return {
        profileId: byEmail.id,
        folderName: byEmail.ftp_folder_name || fullName.trim(),
        playlistName: byEmail.centova_playlist_name || fullName.trim(),
      };
    }

    const { data: updated, error: updateError } = await supabase
      .from("profiles")
      .update({ full_name: fallbackFullName })
      .eq("id", byEmail.id)
      .select("id, full_name, ftp_folder_name, centova_playlist_name")
      .single();

    if (updateError) {
      throw new Error(`Failed to update producer profile full_name: ${updateError.message}`);
    }

    return {
      profileId: updated.id,
      folderName: updated.ftp_folder_name || updated.full_name.trim(),
      playlistName: updated.centova_playlist_name || updated.full_name.trim(),
    };
  }

  const { data: byUserId, error: byUserIdError } = await supabase
    .from("profiles")
    .select("id, producer_email, full_name, ftp_folder_name, centova_playlist_name")
    .eq("user_id", user.id)
    .maybeSingle();

  if (byUserIdError) {
    throw new Error(`Failed to read producer profile: ${byUserIdError.message}`);
  }

  if (byUserId) {
    const fullName =
      typeof byUserId.full_name === "string" && byUserId.full_name.trim()
        ? byUserId.full_name.trim()
        : fallbackFullName;

    const needsEmailUpdate =
      typeof byUserId.producer_email === "string"
        ? byUserId.producer_email.toLowerCase() !== normalizedEmail
        : true;
    const needsNameUpdate =
      typeof byUserId.full_name !== "string" || !byUserId.full_name.trim();

    if (!needsEmailUpdate && !needsNameUpdate) {
      return {
        profileId: byUserId.id,
        folderName: byUserId.ftp_folder_name || fullName,
        playlistName: byUserId.centova_playlist_name || fullName,
      };
    }

    const { data: patched, error: patchError } = await supabase
      .from("profiles")
      .update({
        producer_email: normalizedEmail,
        full_name: fullName,
      })
      .eq("id", byUserId.id)
      .select("id, full_name, ftp_folder_name, centova_playlist_name")
      .single();

    if (patchError) {
      throw new Error(`Failed to update producer profile: ${patchError.message}`);
    }

    return {
      profileId: patched.id,
      folderName: patched.ftp_folder_name || patched.full_name,
      playlistName: patched.centova_playlist_name || patched.full_name,
    };
  }

  const { data: inserted, error: insertError } = await supabase
    .from("profiles")
    .insert({
      user_id: user.id,
      producer_email: normalizedEmail,
      full_name: fallbackFullName,
    })
    .select("id, full_name, ftp_folder_name, centova_playlist_name")
    .single();

  if (insertError) {
    throw new Error(`Failed to create producer profile: ${insertError.message}`);
  }

  return {
    profileId: inserted.id,
    folderName: inserted.ftp_folder_name || inserted.full_name,
    playlistName: inserted.centova_playlist_name || inserted.full_name,
  };
}

async function getPreviousSuccessfulAudioFilenames(
  producerEmail: string,
  currentAudioFilename: string,
) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("submissions")
    .select("audio_filename")
    .ilike("producer_email", producerEmail)
    .eq("ftp_status", "success")
    .neq("audio_filename", currentAudioFilename)
    .order("created_at", { ascending: false })
    .limit(10);

  if (error) {
    throw new Error(`Failed to load previous playlist tracks: ${error.message}`);
  }

  return Array.from(new Set(
    (data || [])
      .map((row) => row.audio_filename?.trim())
      .filter((filename): filename is string => Boolean(filename)),
  ));
}

// ---------------------------------------------------------------------------
// POST handler
// ---------------------------------------------------------------------------

export async function POST(request: Request) {
  const traceId = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let stage = "init";
  let mediaClaimToken: string | null = null;
  let mediaClaimFinalized = false;
  let deliveredAudioFilename = "";
  let deliveredImageFilename = "";
  let deliveredImageObjectKey: string | null = null;
  let audioDeliverySuccessful = false;
  let imageDeliverySuccessful = false;
  let stagedStoryObjectKey: string | null = null;
  let stagedArtworkSourceObjectKey: string | null = null;

  const logContext: {
    uploadType?: "audio" | "cover" | "description" | "all";
    userId?: string;
    userEmail?: string;
    hasAudioObjectKey?: boolean;
    hasImageObjectKey?: boolean;
    hasDescription?: boolean;
    tagsCount?: number;
    selectedShowStart?: string | null;
  } = {};

  try {
    stage = "auth:get-user";
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user || !user.email) {
      console.warn("[SUBMISSIONS_TRACE_UNAUTHORIZED]", { traceId, stage });
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const userEmail = user.email;
    const producerEmail = getProducerEmail(user);
    const producerCalendarEmails = getProducerCalendarEmails(user);
    logContext.userId = user.id;
    logContext.userEmail = userEmail;

    // Parse JSON body (files are already in R2; we receive object keys)
    stage = "request:parse-body";
    const body = (await request.json()) as Record<string, unknown>;

    const uploadTypeRaw = typeof body.uploadType === "string" ? body.uploadType.toLowerCase() : "";
    const uploadType =
      uploadTypeRaw === "cover" ||
      uploadTypeRaw === "description" ||
      uploadTypeRaw === "all"
        ? uploadTypeRaw
        : "audio";
    logContext.uploadType = uploadType;

    const description = typeof body.description === "string" ? body.description : "";
    const selectedShowStartRaw =
      typeof body.selectedShowStart === "string" ? body.selectedShowStart.trim() : "";
    const selectedShowTitleRaw =
      typeof body.selectedShowTitle === "string" ? body.selectedShowTitle.trim() : "";

    if (description.length > MIXCLOUD_DESCRIPTION_MAX_LENGTH) {
      return NextResponse.json(
        { error: `Description cannot exceed ${MIXCLOUD_DESCRIPTION_MAX_LENGTH} characters.` },
        { status: 400 },
      );
    }

    // Tags can arrive as an array (JSON body) or comma-separated string
    const tagsRaw = Array.isArray(body.tags)
      ? (body.tags as string[])
          .filter((t): t is string => typeof t === "string")
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      : parseSubmittedTags(typeof body.tags === "string" ? body.tags : "");
    const tags = tagsRaw;
    logContext.hasDescription = Boolean(description.trim());
    logContext.tagsCount = tags.length;
    logContext.selectedShowStart = selectedShowStartRaw || null;

    const descriptionFileContent = buildDescriptionFileContent(description, tags);

    // Download staged files from R2 if object keys were provided
    const audioObjectKey =
      typeof body.audioObjectKey === "string" ? body.audioObjectKey : null;
    const audioFilenameRaw =
      typeof body.audioFilename === "string" ? body.audioFilename : "audio.mp3";
    const audioContentTypeRaw =
      typeof body.audioContentType === "string" ? body.audioContentType : "audio/mpeg";
    const audioSize =
      typeof body.audioSize === "number" && Number.isFinite(body.audioSize)
        ? Math.max(0, Math.floor(body.audioSize))
        : null;

    const imageObjectKey =
      typeof body.imageObjectKey === "string" ? body.imageObjectKey : null;
    const artworkSourceObjectKey =
      typeof body.artworkSourceObjectKey === "string" ? body.artworkSourceObjectKey : null;
    stagedArtworkSourceObjectKey = artworkSourceObjectKey;
    const imageFilenameRaw =
      typeof body.imageFilename === "string" ? body.imageFilename : "cover.jpg";
    const imageContentTypeRaw =
      typeof body.imageContentType === "string" ? body.imageContentType : "image/jpeg";
    const artworkSourceFilenameRaw =
      typeof body.artworkSourceFilename === "string" ? body.artworkSourceFilename : "artwork-source.jpg";
    const artworkSourceContentTypeRaw =
      typeof body.artworkSourceContentType === "string" ? body.artworkSourceContentType : "image/jpeg";
    const artworkTheme = typeof body.artworkTheme === "string" ? body.artworkTheme : null;
    const storyObjectKey =
      typeof body.storyObjectKey === "string" ? body.storyObjectKey : null;
    const storyFilenameRaw =
      typeof body.storyFilename === "string" ? body.storyFilename : "show-story.jpg";
    const storyContentTypeRaw =
      typeof body.storyContentType === "string" ? body.storyContentType : "image/jpeg";

    const audioFilename = audioObjectKey
      ? createSafeAudioFilename(audioFilenameRaw, audioContentTypeRaw)
      : "";
    const imageFilename = imageObjectKey
      ? createSafeImageFilename(imageFilenameRaw, imageContentTypeRaw)
      : "";
    const artworkSourceFilename = artworkSourceObjectKey
      ? createSafeImageFilename(artworkSourceFilenameRaw, artworkSourceContentTypeRaw)
      : "";
    const storyFilename = storyObjectKey
      ? createSafeImageFilename(storyFilenameRaw, storyContentTypeRaw)
      : "";
    const audioContentType = audioContentTypeRaw.toLowerCase();
    const imageContentType = imageContentTypeRaw.toLowerCase();
    const artworkSourceContentType = artworkSourceContentTypeRaw.toLowerCase();
    const storyContentType = storyContentTypeRaw.toLowerCase();
    stagedStoryObjectKey = storyObjectKey;

    logContext.hasAudioObjectKey = Boolean(audioObjectKey);
    logContext.hasImageObjectKey = Boolean(imageObjectKey);

    console.info("[SUBMISSIONS_TRACE_START]", {
      traceId,
      stage,
      ...logContext,
    });

    stage = "staging:validate-r2-ownership";
    const [audioObjectMeta, imageObjectMeta, artworkSourceObjectMeta, storyObjectMeta] = await Promise.all([
      audioObjectKey
        ? validateStagedObject(audioObjectKey, user.id, "audio", audioFilename, audioContentType)
        : null,
      imageObjectKey
        ? validateStagedObject(imageObjectKey, user.id, "image", imageFilename, imageContentType)
        : null,
      artworkSourceObjectKey
        ? validateStagedObject(artworkSourceObjectKey, user.id, "image", artworkSourceFilename, artworkSourceContentType)
        : null,
      storyObjectKey
        ? validateStagedObject(storyObjectKey, user.id, "image", storyFilename, storyContentType)
        : null,
    ]);

    stage = "staging:download-from-r2";
    const [optionalImage, optionalArtworkSource, optionalStoryArtwork] = await Promise.all([
      imageObjectKey ? downloadFromR2(imageObjectKey, imageContentType, imageFilename) : null,
      artworkSourceObjectKey
        ? downloadFromR2(artworkSourceObjectKey, artworkSourceContentType, artworkSourceFilename)
        : null,
      storyObjectKey ? downloadFromR2(storyObjectKey, storyContentType, storyFilename) : null,
    ]);

    const hasMetadataPayload = Boolean(selectedShowStartRaw)
      && (Object.hasOwn(body, "description") || Object.hasOwn(body, "tags"));
    const hasAnyPayload =
      Boolean(audioObjectKey) || Boolean(optionalImage) || Boolean(descriptionFileContent) || hasMetadataPayload;
    if (!hasAnyPayload) {
      console.warn("[SUBMISSIONS_TRACE_NO_PAYLOAD]", { traceId, stage, ...logContext });
      return NextResponse.json({ error: "At least one upload input is required." }, { status: 400 });
    }

    stage = "validation:submission";
    const validationError = validateSubmission(
      null,
      optionalImage,
      description,
      tags,
      uploadType,
      audioObjectKey
        ? {
            name: audioFilename,
            type: audioContentType,
            size: audioSize,
          }
        : null,
    );
    if (validationError) {
      console.warn("[SUBMISSIONS_TRACE_VALIDATION_ERROR]", {
        traceId,
        stage,
        validationError,
        ...logContext,
      });
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    stage = "profile:resolve-producer";
    const producerProfile = await getProducerFolderNameFromProfilesTable({
      id: user.id,
      email: producerEmail,
      user_metadata: user.user_metadata,
    });
    const producerFolderName = producerProfile.folderName;
    const producerPlaylistName = producerProfile.playlistName;
    let previousAudioFilenames: string[] = [];

    let ftpResult;
    let driveResult;
    let centovaResult: { success: boolean; message: string } | null = null;
    let uploadedImageFilename = optionalImage?.name || "";
    let uploadedAudioFilename = audioObjectKey ? audioFilename : "";
    let retainedImageObjectKey: string | null = null;
    let existingImageObjectKey: string | null = null;

    stage = "calendar:fetch-upcoming";
    const upcomingShows = await getUpcomingShowsByProducerEmail(producerCalendarEmails);
    const nextShow = upcomingShows[0];
    const showStart = nextShow?.startsAt || null;
    const selectedShowStart =
      selectedShowStartRaw && isValidShowStart(selectedShowStartRaw) ? selectedShowStartRaw : null;
    const selectedShowTitle = selectedShowTitleRaw || nextShow?.title || "show-description";
    let persistedShowStart = selectedShowStart || showStart;
    const dateForSuffix = selectedShowStart || showStart;
    const descriptionFilenameHint = dateForSuffix
      ? `${selectedShowTitle}-${formatShowDateDdMmYy(dateForSuffix)}`
      : audioFilename || "show-description";

    const episodeAiringDate = toAiringDateIso(persistedShowStart);
    if ((!persistedShowStart || !episodeAiringDate) && (audioObjectKey || optionalImage || hasMetadataPayload)) {
      return NextResponse.json(
        { error: "A valid show must be selected before uploading media." },
        { status: 400 },
      );
    }

    const audioUploadFilename = audioObjectKey && episodeAiringDate
      ? canonicalAudioFilename(producerFolderName, selectedShowTitle, episodeAiringDate)
      : "";
    previousAudioFilenames = audioObjectKey
      ? await getPreviousSuccessfulAudioFilenames(producerEmail, audioUploadFilename)
      : [];

    if (persistedShowStart && episodeAiringDate) {
      stage = "episode:save-metadata";
      await saveEpisodeMetadata({
        producerEmail,
        showStartAt: persistedShowStart,
        airingDate: episodeAiringDate,
        description,
        tags,
      });
    }

    if ((audioObjectKey || optionalImage) && persistedShowStart && episodeAiringDate) {
      stage = "episode:claim-media";
      mediaClaimToken = randomUUID();
      const episode = await claimEpisodeMedia({
        producerEmail,
        showStartAt: persistedShowStart,
        airingDate: episodeAiringDate,
        hasAudio: Boolean(audioObjectKey),
        hasImage: Boolean(optionalImage),
        claimToken: mediaClaimToken,
      });
      existingImageObjectKey = episode.image_object_key;
    }

    stage = "audit:delivery-attempted";
    await writeUploadSecurityEvent({
      traceId,
      actorUserId: user.id,
      actorEmail: userEmail,
      eventType: "delivery_attempted",
      outcome: "pending",
      uploadType,
      stagedObjectKeys: [audioObjectKey, imageObjectKey, artworkSourceObjectKey, storyObjectKey].filter(
        (objectKey): objectKey is string => Boolean(objectKey),
      ),
      audioFilename,
      imageFilename,
      targetProducerFolder: producerFolderName,
      details: {
        audio_size_bytes: audioObjectMeta?.contentLength ?? null,
        audio_storage_etag: audioObjectMeta?.eTag ?? null,
        image_size_bytes: imageObjectMeta?.contentLength ?? null,
        image_storage_etag: imageObjectMeta?.eTag ?? null,
        artwork_source_size_bytes: artworkSourceObjectMeta?.contentLength ?? null,
        artwork_source_storage_etag: artworkSourceObjectMeta?.eTag ?? null,
        story_size_bytes: storyObjectMeta?.contentLength ?? null,
        story_storage_etag: storyObjectMeta?.eTag ?? null,
        has_description: Boolean(descriptionFileContent),
      },
    });

    if (uploadType === "audio") {
      stage = "route:audio";
      if (!audioObjectKey) {
        throw new Error("Audio object key is missing for audio submission.");
      }

      const audioUploadName = audioUploadFilename;
      const audioStream = await getR2ObjectStream(audioObjectKey);
      const audioResult = await routeAudioStreamToFtp(
        audioStream,
        producerFolderName,
        audioUploadName,
      );
      uploadedAudioFilename = audioUploadName;
      audioDeliverySuccessful = audioResult.success;
      deliveredAudioFilename = audioResult.success ? audioUploadName : "";

      ftpResult = {
        success: audioResult.success,
        destination: "ftp" as const,
        message: audioResult.message,
      };

      driveResult = {
        success: true,
        destination: "google-drive" as const,
        message: "Cover upload skipped for audio action.",
      };

      // Update Centova playlist if audio uploaded successfully to an upcoming show
      if (audioResult.success && persistedShowStart && isUpcomingShowStart(persistedShowStart)) {
        stage = "centova:update-playlist";
        centovaResult = await updateShowPlaylist(
          producerPlaylistName,
          audioUploadName,
          persistedShowStart,
          producerFolderName,
          previousAudioFilenames,
        );
      }
    } else if (uploadType === "description") {
      stage = "route:description";
      const descriptionResult = await routeDescriptionToFtp(
        descriptionFileContent,
        producerFolderName,
        descriptionFilenameHint,
      );

      const descriptionShowStart =
        selectedShowStart || showStart || (await getNextUpcomingShowStartByProducerEmail(producerCalendarEmails));
      persistedShowStart = descriptionShowStart;

      if (!descriptionShowStart) {
        throw new Error("No upcoming calendar shows found for this producer.");
      }

      const weekdayFolderId = await getDriveWeekdayFolderIdForShowStart(descriptionShowStart);
      const driveDescriptionResult = await routeTextToDrive(
        descriptionFileContent,
        buildDescriptionDriveFilename(producerFolderName, descriptionShowStart),
        weekdayFolderId,
      );

      ftpResult = descriptionResult;
      driveResult = driveDescriptionResult;
    } else if (uploadType === "all") {
      stage = "route:all";
      const ftpMessages: string[] = [];
      let ftpSuccess = true;
      let audioUploadSuccessful = false;

      if (audioObjectKey) {
        const audioUploadName = audioUploadFilename;
        const audioStream = await getR2ObjectStream(audioObjectKey);
        const audioResult = await routeAudioStreamToFtp(
          audioStream,
          producerFolderName,
          audioUploadName,
        );
        uploadedAudioFilename = audioUploadName;
        ftpSuccess = ftpSuccess && audioResult.success;
        audioUploadSuccessful = audioResult.success;
        audioDeliverySuccessful = audioResult.success;
        deliveredAudioFilename = audioResult.success ? audioUploadName : "";
        ftpMessages.push(audioResult.message);
      }

      if (descriptionFileContent) {
        const descriptionResult = await routeDescriptionToFtp(
          descriptionFileContent,
          producerFolderName,
          descriptionFilenameHint,
        );
        ftpSuccess = ftpSuccess && descriptionResult.success;
        ftpMessages.push(descriptionResult.message);
      }

      const driveMessages: string[] = [];
      let driveSuccess = true;

      const driveShowStart =
        selectedShowStart || showStart || (await getNextUpcomingShowStartByProducerEmail(producerCalendarEmails));
      persistedShowStart = driveShowStart;

      if ((optionalImage || descriptionFileContent) && !driveShowStart) {
        throw new Error("No upcoming calendar shows found for this producer.");
      }

      const weekdayFolderId = driveShowStart
        ? await getDriveWeekdayFolderIdForShowStart(driveShowStart)
        : null;

      if (optionalImage) {
        const coverShowStart = driveShowStart as string;

        const coverFilenamePrefix = buildCoverFilenamePrefix(producerFolderName, coverShowStart);
        uploadedImageFilename = sanitizeFilename(applyShowDateSuffixToFilename(
          optionalImage.name,
          coverShowStart,
          "show-cover",
        ));

        const ftpCoverResult = await routeCoverToFtp(
          optionalImage,
          producerFolderName,
          uploadedImageFilename,
        );
        const driveCoverResult = await routeImageToDrive(
          optionalImage,
          weekdayFolderId as string,
          coverFilenamePrefix,
          uploadedImageFilename,
        );

        ftpSuccess = ftpSuccess && ftpCoverResult.success;
        ftpMessages.push(ftpCoverResult.message);

        driveSuccess = driveSuccess && driveCoverResult.success;
        driveMessages.push(driveCoverResult.message);
        imageDeliverySuccessful = ftpCoverResult.success && driveCoverResult.success;
        deliveredImageFilename = imageDeliverySuccessful ? uploadedImageFilename : "";
      }

      if (descriptionFileContent) {
        const driveDescriptionResult = await routeTextToDrive(
          descriptionFileContent,
          buildDescriptionDriveFilename(producerFolderName, driveShowStart as string),
          weekdayFolderId as string,
        );
        driveSuccess = driveSuccess && driveDescriptionResult.success;
        driveMessages.push(driveDescriptionResult.message);
      }

      ftpResult = {
        success: ftpSuccess,
        destination: "ftp" as const,
        message: ftpMessages.length > 0 ? ftpMessages.join(" ").trim() : "No FTP payload uploaded.",
      };
      driveResult = {
        success: driveSuccess,
        destination: "google-drive" as const,
        message:
          driveMessages.length > 0
            ? driveMessages.join(" ").trim()
            : "No Google Drive payload uploaded.",
      };

      // Update Centova playlist if audio uploaded successfully to an upcoming show
      if (audioUploadSuccessful && persistedShowStart && isUpcomingShowStart(persistedShowStart)) {
        stage = "centova:update-playlist";
        centovaResult = await updateShowPlaylist(
          producerPlaylistName,
          uploadedAudioFilename,
          persistedShowStart,
          producerFolderName,
          previousAudioFilenames,
        );
      }
    } else {
      stage = "route:cover";
      const coverShowStart =
        selectedShowStart || showStart || (await getNextUpcomingShowStartByProducerEmail(producerCalendarEmails));
      persistedShowStart = coverShowStart;

      if (!coverShowStart) {
        throw new Error("No upcoming calendar shows found for this producer.");
      }

      const coverFilenamePrefix = buildCoverFilenamePrefix(producerFolderName, coverShowStart);
      uploadedImageFilename = sanitizeFilename(applyShowDateSuffixToFilename(
        (optionalImage as File).name,
        coverShowStart,
        "show-cover",
      ));

      const shouldUploadToDrive = isUpcomingShowStart(coverShowStart);

      const ftpCoverResult = await routeCoverToFtp(
        optionalImage as File,
        producerFolderName,
        uploadedImageFilename,
      );
      const driveCoverResult = shouldUploadToDrive
        ? await (async () => {
            const weekdayFolderId = await getDriveWeekdayFolderIdForShowStart(coverShowStart);
            return routeImageToDrive(
              optionalImage as File,
              weekdayFolderId,
              coverFilenamePrefix,
              uploadedImageFilename,
            );
          })()
        : {
            success: true,
            destination: "google-drive" as const,
            message: "Cover upload to Google Drive skipped for previous show selection.",
          };

      ftpResult = ftpCoverResult;
      driveResult = driveCoverResult;
      imageDeliverySuccessful = ftpCoverResult.success && driveCoverResult.success;
      deliveredImageFilename = imageDeliverySuccessful ? uploadedImageFilename : "";
    }

    try {
      stage = "persist:submission-status";
      if (!persistedShowStart) {
        throw new Error("The selected episode start time could not be resolved.");
      }
      const finalShowStart = persistedShowStart;
      const airingDate = toAiringDateIso(finalShowStart);
      retainedImageObjectKey = imageObjectKey && optionalImage
        ? await retainCoverInR2(imageObjectKey, user.id, airingDate, optionalImage, existingImageObjectKey, artworkTheme)
        : null;
      if (artworkSourceObjectKey && optionalArtworkSource && retainedImageObjectKey) {
        await retainArtworkSourceInR2(
          artworkSourceObjectKey,
          retainedImageObjectKey,
          optionalArtworkSource,
        );
        stagedArtworkSourceObjectKey = null;
      }
      deliveredImageObjectKey = imageDeliverySuccessful ? retainedImageObjectKey : null;
      await persistSubmissionStatus({
        producerProfileId: producerProfile.profileId,
        producerEmail,
        audioFilename: uploadedAudioFilename,
        audioObjectKey,
        audioFtpFolder: uploadedAudioFilename ? producerFolderName : null,
        imageFilename: uploadedImageFilename,
        imageObjectKey: retainedImageObjectKey,
        showStartAt: finalShowStart,
        airingDate,
        submittedDescription: description,
        submittedTags: tags,
        ftpStatus: ftpResult.success ? "success" : "failed",
        driveStatus: driveResult.success ? "success" : "failed",
        centovaStatus: centovaResult ? (centovaResult.success ? "success" : "failed") : null,
        ftpMessage: ftpResult.message,
        driveMessage: driveResult.message,
        centovaMessage: centovaResult?.message || null,
      });
    } catch (error) {
      console.error("[SUBMISSIONS_TRACE_PERSIST_FAILED]", {
        traceId,
        stage,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        ...logContext,
      });
      if (mediaClaimToken && !mediaClaimFinalized) {
        await finalizeEpisodeMedia({
          claimToken: mediaClaimToken,
          audioFilename: uploadedAudioFilename,
          imageFilename: uploadedImageFilename,
          imageObjectKey: imageDeliverySuccessful ? retainedImageObjectKey : null,
          audioSuccess: audioDeliverySuccessful,
          imageSuccess: imageDeliverySuccessful,
        }).then(() => {
          mediaClaimFinalized = true;
        }).catch((finalizeError) => {
          console.error("[SUBMISSIONS_SLOT_FINALIZE_FAILED]", {
            traceId,
            error: finalizeError instanceof Error ? finalizeError.message : String(finalizeError),
          });
        });
      }
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? `Upload routed but status persistence failed: ${error.message}`
              : "Upload routed but status persistence failed.",
          ftp: ftpResult,
          drive: driveResult,
        },
        { status: 500 },
      );
    }

    const allSucceeded = ftpResult.success && driveResult.success && (!centovaResult || centovaResult.success);

    if (mediaClaimToken) {
      stage = "episode:finalize-media";
      await finalizeEpisodeMedia({
        claimToken: mediaClaimToken,
        audioFilename: uploadedAudioFilename,
        imageFilename: uploadedImageFilename,
        imageObjectKey: imageDeliverySuccessful ? retainedImageObjectKey : null,
        audioSuccess: audioDeliverySuccessful,
        imageSuccess: imageDeliverySuccessful,
      });
      mediaClaimFinalized = true;
    }

    if (imageDeliverySuccessful && persistedShowStart) {
      stage = "sharing-placeholder:replace";
      await removeSharingArtworkPlaceholder(producerEmail, persistedShowStart).catch((cleanupError) => {
        console.error("Submitted artwork could not remove its sharing placeholder:", cleanupError);
      });
    }

    stage = "audit:delivery-completed";
    await writeUploadSecurityEvent({
      traceId,
      actorUserId: user.id,
      actorEmail: userEmail,
      eventType: "delivery_completed",
      outcome: allSucceeded ? "success" : ftpResult.success || driveResult.success ? "partial" : "failed",
      uploadType,
      stagedObjectKeys: [audioObjectKey, imageObjectKey].filter(
        (objectKey): objectKey is string => Boolean(objectKey),
      ),
      audioFilename: uploadedAudioFilename,
      imageFilename: uploadedImageFilename,
      targetProducerFolder: producerFolderName,
      details: {
        ftp_status: ftpResult.success ? "success" : "failed",
        drive_status: driveResult.success ? "success" : "failed",
        centova_status: centovaResult ? (centovaResult.success ? "success" : "failed") : null,
      },
    });

    // Fire media-specific confirmation emails non-blocking — they do not affect the response.
    if (audioDeliverySuccessful || imageDeliverySuccessful) {
      stage = "email:confirmation";
      const storyArtwork = imageDeliverySuccessful && optionalStoryArtwork
        ? {
            filename: optionalStoryArtwork.name,
            content: Buffer.from(await optionalStoryArtwork.arrayBuffer()),
            contentType: optionalStoryArtwork.type || "image/jpeg",
          }
        : null;
      if (storyObjectKey) {
        await deleteStagedObject(storyObjectKey).catch((cleanupError: unknown) => {
          console.error("Failed to remove staged story artwork:", cleanupError);
        });
        stagedStoryObjectKey = null;
      }

      const confirmationEmails: Promise<void>[] = [];
      if (imageDeliverySuccessful) {
        confirmationEmails.push(sendCoverConfirmationEmail({
          to: userEmail,
          producerName: producerFolderName,
          showTitle: selectedShowTitle,
          showStartAt: persistedShowStart,
          storyArtwork,
        }));
      }
      if (audioDeliverySuccessful) {
        confirmationEmails.push(sendAudioConfirmationEmail({
          to: userEmail,
          producerName: producerFolderName,
          showTitle: selectedShowTitle,
          showStartAt: persistedShowStart,
        }));
      }

      void Promise.allSettled(confirmationEmails).then((results) => {
        for (const result of results) {
          if (result.status === "rejected") {
            console.error("Failed to send media confirmation email:", result.reason);
          }
        }
      });
    } else if (storyObjectKey) {
      await deleteStagedObject(storyObjectKey).catch((cleanupError: unknown) => {
        console.error("Failed to remove unused staged story artwork:", cleanupError);
      });
      stagedStoryObjectKey = null;
    }

    console.info("[SUBMISSIONS_TRACE_SUCCESS]", {
      traceId,
      stage,
      allSucceeded,
      ftpSuccess: ftpResult.success,
      driveSuccess: driveResult.success,
      centovaSuccess: centovaResult ? centovaResult.success : null,
      ...logContext,
    });

    if (allSucceeded && persistedShowStart) {
      await revokeReminderAccess(producerEmail, persistedShowStart).catch((error: unknown) => {
        console.error("Failed to revoke reminder access after submission:", error);
      });
    }

    return NextResponse.json(
      {
        success: allSucceeded,
        ftp: ftpResult,
        drive: driveResult,
        ...(centovaResult && { centova: centovaResult }),
      },
      { status: allSucceeded ? 200 : 207 },
    );
  } catch (error) {
    if (stagedArtworkSourceObjectKey) {
      await deleteStagedObject(stagedArtworkSourceObjectKey).catch((cleanupError: unknown) => {
        console.error("Failed to remove staged artwork source after submission error:", cleanupError);
      });
      stagedArtworkSourceObjectKey = null;
    }
    if (stagedStoryObjectKey) {
      await deleteStagedObject(stagedStoryObjectKey).catch((cleanupError: unknown) => {
        console.error("Failed to remove staged story artwork after submission error:", cleanupError);
      });
      stagedStoryObjectKey = null;
    }
    if (mediaClaimToken && !mediaClaimFinalized) {
      await finalizeEpisodeMedia({
        claimToken: mediaClaimToken,
        audioFilename: deliveredAudioFilename,
        imageFilename: deliveredImageFilename,
        imageObjectKey: deliveredImageObjectKey,
        audioSuccess: audioDeliverySuccessful,
        imageSuccess: imageDeliverySuccessful,
      }).catch((releaseError) => {
        console.error("[SUBMISSIONS_SLOT_RELEASE_FAILED]", {
          traceId,
          error: releaseError instanceof Error ? releaseError.message : String(releaseError),
        });
      });
    }

    const errorMessage = error instanceof Error ? error.message : "";
    console.error("[SUBMISSIONS_TRACE_UNHANDLED]", {
      traceId,
      stage,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      ...logContext,
    });

    if (errorMessage.toLowerCase().includes("multipart")) {
      return NextResponse.json(
        {
          error:
            "Upload stream was interrupted while receiving files. Please retry and keep the tab open until submission finishes.",
        },
        { status: 400 },
      );
    }

    if (stage === "episode:claim-media" || stage === "episode:save-metadata") {
      return NextResponse.json(
        { error: errorMessage || "This media component has already been submitted." },
        { status: 409 },
      );
    }

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? `Submission request failed: ${error.message}`
            : "Submission request failed unexpectedly.",
      },
      { status: 500 },
    );
  }
}
