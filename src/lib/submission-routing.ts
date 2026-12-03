import { Client } from "basic-ftp";
import { randomUUID } from "crypto";
import { google } from "googleapis";
import { Readable } from "stream";
import { createClient } from "@supabase/supabase-js";
import { getGoogleDriveOAuthClientFromStoredToken } from "@/lib/google-drive-oauth";
import {
  requireDriveDestinationFolderId,
  resolveDriveWeekdayFolderId,
} from "@/lib/google-drive-destination.mjs";

const MAX_AUDIO_BYTES = 900 * 1024 * 1024;

export type RouteResult = {
  success: boolean;
  destination: "ftp" | "google-drive";
  message: string;
  externalId?: string;
};

export type PersistPayload = {
  producerProfileId?: string | null;
  producerEmail: string;
  audioFilename: string;
  audioObjectKey?: string | null;
  audioFtpFolder?: string | null;
  imageFilename: string;
  imageObjectKey?: string | null;
  showStartAt?: string | null;
  airingDate?: string | null;
  submittedDescription?: string | null;
  submittedTags?: string[];
  ftpStatus: "success" | "failed";
  driveStatus: "success" | "failed";
  centovaStatus?: "success" | "failed" | null;
  ftpMessage: string;
  driveMessage: string;
  centovaMessage?: string | null;
};

export type EpisodeState = {
  description: string;
  tags: string[];
  audio_filename: string | null;
  image_filename: string | null;
  image_object_key: string | null;
  audio_submitted_at: string | null;
  image_submitted_at: string | null;
  completed_at: string | null;
};

function getRequiredEnv(name: string) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getOptionalEnv(name: string) {
  const value = process.env[name];
  return typeof value === "string" ? value : null;
}

export function sanitizeFilename(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function sanitizeDescriptionToFilenameBase(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

async function uploadBytesToFtpProducerFolder(
  bytes: Buffer,
  uploadName: string,
  producerFolderName: string,
): Promise<RouteResult> {
  return uploadReadableToFtpProducerFolder(Readable.from(bytes), uploadName, producerFolderName);
}

async function uploadReadableToFtpProducerFolder(
  readable: Readable,
  uploadName: string,
  producerFolderName: string,
): Promise<RouteResult> {
  const host = getRequiredEnv("FTP_HOST");
  const user = getRequiredEnv("FTP_USER");
  const password = getRequiredEnv("FTP_PASSWORD");
  const secure = process.env.FTP_SECURE === "true";
  const producerRootDir = process.env.FTP_PRODUCER_ROOT_DIR || "/";

  if (!producerFolderName.trim()) {
    return {
      success: false,
      destination: "ftp",
      message: "Producer folder name is missing.",
    };
  }

  if (producerFolderName.includes("/") || producerFolderName.includes("..")) {
    return {
      success: false,
      destination: "ftp",
      message: "Producer folder name contains invalid path characters.",
    };
  }

  const targetDir = `${producerRootDir.replace(/\/$/, "")}/${producerFolderName.trim()}`;
  const client = new Client();
  client.ftp.verbose = false;

  try {
    await client.access({ host, user, password, secure });
    await client.cd(targetDir);
    await client.uploadFrom(readable, uploadName);

    return {
      success: true,
      destination: "ftp",
      message: `File uploaded to FTP folder ${targetDir} as ${uploadName}`,
    };
  } catch (error) {
    return {
      success: false,
      destination: "ftp",
      message:
        error instanceof Error
          ? `FTP upload failed for folder ${targetDir}: ${error.message}`
          : `FTP upload failed for folder ${targetDir}`,
    };
  } finally {
    client.close();
  }
}

type AudioValidationMeta = {
  name: string;
  type: string;
  size?: number | null;
};

function getAudioValidationMeta(audio: File | null, fallbackAudioMeta?: AudioValidationMeta | null) {
  if (audio) {
    return {
      name: audio.name,
      type: audio.type,
      size: audio.size,
    };
  }

  if (fallbackAudioMeta) {
    return fallbackAudioMeta;
  }

  return null;
}

function validateAudioMeta(meta: AudioValidationMeta) {
  const isMp3 = meta.type === "audio/mpeg" || meta.name.toLowerCase().endsWith(".mp3");
  if (!isMp3) {
    return "Audio must be an MP3 file.";
  }

  if (typeof meta.size === "number" && Number.isFinite(meta.size) && meta.size > MAX_AUDIO_BYTES) {
    return "Audio exceeds 900 MB maximum size.";
  }

  return null;
}

export function validateSubmission(
  audio: File | null,
  image: File | null,
  description: string,
  tags: string[],
  uploadType: "audio" | "cover" | "description" | "all",
  fallbackAudioMeta?: AudioValidationMeta | null,
): string | null {
  const hasTextPayload = Boolean(description.trim()) || tags.length > 0;

  if (uploadType === "all") {
    const audioMeta = getAudioValidationMeta(audio, fallbackAudioMeta);
    if (audioMeta) {
      const audioValidationError = validateAudioMeta(audioMeta);
      if (audioValidationError) {
        return audioValidationError;
      }
    }

    if (image && !image.type.startsWith("image/")) {
      return "Cover must be a standard image file type.";
    }

    return null;
  }

  if (uploadType === "audio") {
    const audioMeta = getAudioValidationMeta(audio, fallbackAudioMeta);
    if (!audioMeta) {
      return "Audio file is required.";
    }

    const audioValidationError = validateAudioMeta(audioMeta);
    if (audioValidationError) {
      return audioValidationError;
    }

    if (!hasTextPayload) {
      return "Show description or tags are required.";
    }
  }

  if (uploadType === "description" && !hasTextPayload) {
    return "Show description or tags are required.";
  }

  if (uploadType === "cover" && !image) {
    return "Cover image is required.";
  }

  if (image && !image.type.startsWith("image/")) {
    return "Cover must be a standard image file type.";
  }

  return null;
}

export async function routeAudioToFtp(
  audio: File,
  producerFolderName: string,
  uploadNameOverride?: string,
): Promise<RouteResult> {
  const uploadName = uploadNameOverride || audio.name;
  const bytes = Buffer.from(await audio.arrayBuffer());
  const result = await uploadBytesToFtpProducerFolder(bytes, uploadName, producerFolderName);

  return {
    ...result,
    message: result.success
      ? `Audio uploaded to FTP as ${uploadName}`
      : `Audio upload failed: ${result.message}`,
  };
}

export async function routeAudioStreamToFtp(
  audioStream: Readable,
  producerFolderName: string,
  uploadName: string,
): Promise<RouteResult> {
  const result = await uploadReadableToFtpProducerFolder(audioStream, uploadName, producerFolderName);

  return {
    ...result,
    message: result.success
      ? `Audio uploaded to FTP as ${uploadName}`
      : `Audio upload failed: ${result.message}`,
  };
}

export async function routeDescriptionToFtp(
  description: string,
  producerFolderName: string,
  baseNameHint?: string,
): Promise<RouteResult> {
  const hintBase = sanitizeDescriptionToFilenameBase(baseNameHint || "show-description");
  const fallbackBase = `show-description-${randomUUID().slice(0, 8)}`;
  const filenameBase = hintBase || fallbackBase;
  const uploadName = `${filenameBase}.txt`;
  const bytes = Buffer.from(description, "utf8");

  const result = await uploadBytesToFtpProducerFolder(bytes, uploadName, producerFolderName);
  return {
    ...result,
    message: result.success
      ? `Description uploaded to FTP as ${uploadName}`
      : `Description upload failed: ${result.message}`,
  };
}

export async function routeCoverToFtp(
  image: File,
  producerFolderName: string,
  uploadName: string,
): Promise<RouteResult> {
  const safeName = sanitizeFilename(uploadName || image.name || `cover-${randomUUID()}`);
  const bytes = Buffer.from(await image.arrayBuffer());

  const result = await uploadBytesToFtpProducerFolder(bytes, safeName, producerFolderName);
  return {
    ...result,
    message: result.success
      ? `Cover uploaded to FTP as ${safeName}`
      : `Cover upload failed: ${result.message}`,
  };
}

type DriveAuthSelection = {
  auth: InstanceType<typeof google.auth.JWT> | InstanceType<typeof google.auth.OAuth2>;
  source: "oauth" | "service-account";
  oauthInvalidGrant: boolean;
};

async function getDriveAuth(): Promise<DriveAuthSelection> {
  const oauthClient = await getGoogleDriveOAuthClientFromStoredToken();
  if (oauthClient) {
    try {
      await oauthClient.getAccessToken();
      return { auth: oauthClient, source: "oauth", oauthInvalidGrant: false };
    } catch (error) {
      const message = error instanceof Error ? error.message.toLowerCase() : "";
      if (!message.includes("invalid_grant")) {
        throw error;
      }

      const allowServiceAccountFallback =
        process.env.GOOGLE_DRIVE_ALLOW_SERVICE_ACCOUNT_FALLBACK === "true";
      if (!allowServiceAccountFallback) {
        throw new Error(
          "Stored Google Drive OAuth refresh token is invalid. Reconnect Google Drive in this same environment, or set GOOGLE_DRIVE_ALLOW_SERVICE_ACCOUNT_FALLBACK=true to allow service-account fallback.",
        );
      }
    }
  }

  const serviceAccountEmail = getOptionalEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKeyRaw = getOptionalEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY");
  if (!serviceAccountEmail || !privateKeyRaw) {
    throw new Error(
      "Google Drive auth is not configured. Connect Google Drive in Dashboard or provide service account credentials.",
    );
  }

  const serviceAccountAuth = new google.auth.JWT({
    email: serviceAccountEmail,
    key: privateKeyRaw.replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/drive"],
  });

  return {
    auth: serviceAccountAuth,
    source: "service-account",
    oauthInvalidGrant: Boolean(oauthClient),
  };
}

function getWeekdayFolderName(showStart: string) {
  const parsed = new Date(showStart);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  const map = [
    "07 Sunday",
    "01 Monday",
    "02 Tuesday",
    "03 Wednesday",
    "04 Thursday",
    "05 Friday",
    "06 Saturday",
  ];

  return map[parsed.getDay()] || null;
}

function normalizeWeekdayFolderName(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function getDriveWeekdayFolderIdForShowStart(showStart: string) {
  const parentFolderId = getRequiredEnv("GOOGLE_DRIVE_FOLDER_ID");
  const expectedFolderName = getWeekdayFolderName(showStart);

  if (!expectedFolderName) {
    throw new Error("Could not determine show weekday from calendar start time.");
  }

  const authSelection = await getDriveAuth();
  const drive = google.drive({ version: "v3", auth: authSelection.auth });

  const foldersResponse = await drive.files.list({
    q: `'${parentFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: "files(id,name)",
    pageSize: 100,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  const folders = foldersResponse.data.files ?? [];
  const normalizedExpected = normalizeWeekdayFolderName(expectedFolderName);
  const match = folders.find(
    (folder) =>
      typeof folder.name === "string" &&
      normalizeWeekdayFolderName(folder.name) === normalizedExpected,
  );

  return resolveDriveWeekdayFolderId(match?.id);
}

export async function routeImageToDrive(
  image: File,
  destinationFolderId: string,
  filenamePrefix?: string,
  uploadNameOverride?: string,
): Promise<RouteResult> {
  try {
    const folderId = requireDriveDestinationFolderId(destinationFolderId);
    const authSelection = await getDriveAuth();
    const drive = google.drive({ version: "v3", auth: authSelection.auth });
    const originalName = image.name || `cover-${randomUUID()}`;
    const uploadName = uploadNameOverride
      ? uploadNameOverride
      : filenamePrefix
        ? `${filenamePrefix}-${originalName}`
        : originalName;
    const bytes = Buffer.from(await image.arrayBuffer());

    if (authSelection.source === "service-account") {
      const folderResponse = await drive.files.get({
        fileId: folderId,
        fields: "id,driveId",
        supportsAllDrives: true,
      });

      if (!folderResponse.data.driveId) {
        const oauthReason = authSelection.oauthInvalidGrant
          ? "Stored OAuth token is invalid or expired. Reconnect Google Drive from Dashboard."
          : "No Google Drive OAuth token is connected.";

        return {
          success: false,
          destination: "google-drive",
          message: `Google Drive upload failed: service accounts can only upload reliably to Shared Drives. ${oauthReason}`,
        };
      }
    }

    const escapedUploadName = uploadName.replace(/'/g, "\\'");
    const existingFiles = await drive.files.list({
      q: `'${folderId}' in parents and name='${escapedUploadName}' and trashed=false`,
      fields: "files(id)",
      pageSize: 10,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const existingFileId = existingFiles.data.files?.find((file) => file.id)?.id;
    const storedFile = existingFileId
      ? await drive.files.update({
          fileId: existingFileId,
          media: {
            mimeType: image.type || "application/octet-stream",
            body: Readable.from(bytes),
          },
          fields: "id,name",
          supportsAllDrives: true,
        })
      : await drive.files.create({
          requestBody: {
            name: uploadName,
            parents: [folderId],
          },
          media: {
            mimeType: image.type || "application/octet-stream",
            body: Readable.from(bytes),
          },
          fields: "id,name",
          supportsAllDrives: true,
        });

    return {
      success: true,
      destination: "google-drive",
      message: `Cover uploaded to Google Drive as ${uploadName}`,
      externalId: storedFile.data.id || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Google Drive upload failed";
    if (message.toLowerCase().includes("service accounts do not have storage quota")) {
      return {
        success: false,
        destination: "google-drive",
        message:
          "Google Drive upload failed: target folder appears to be in My Drive while using a service account. Use a Shared Drive folder for GOOGLE_DRIVE_FOLDER_ID (and weekday folders) or reconnect Google Drive OAuth.",
      };
    }

    return {
      success: false,
      destination: "google-drive",
      message,
    };
  }
}

export async function deleteDriveFile(fileId: string) {
  const authSelection = await getDriveAuth();
  const drive = google.drive({ version: "v3", auth: authSelection.auth });
  try {
    await drive.files.delete({ fileId, supportsAllDrives: true });
  } catch (error: unknown) {
    const status = typeof error === "object" && error !== null && "code" in error
      ? Number((error as { code?: unknown }).code)
      : null;
    if (status !== 404) throw error;
  }
}

export async function routeTextToDrive(
  content: string,
  uploadName: string,
  destinationFolderId: string,
): Promise<RouteResult> {
  try {
    const folderId = requireDriveDestinationFolderId(destinationFolderId);
    const authSelection = await getDriveAuth();
    const drive = google.drive({ version: "v3", auth: authSelection.auth });
    const bytes = Buffer.from(content, "utf8");

    if (authSelection.source === "service-account") {
      const folderResponse = await drive.files.get({
        fileId: folderId,
        fields: "id,driveId",
        supportsAllDrives: true,
      });

      if (!folderResponse.data.driveId) {
        const oauthReason = authSelection.oauthInvalidGrant
          ? "Stored OAuth token is invalid or expired. Reconnect Google Drive from Dashboard."
          : "No Google Drive OAuth token is connected.";

        return {
          success: false,
          destination: "google-drive",
          message: `Google Drive upload failed: service accounts can only upload reliably to Shared Drives. ${oauthReason}`,
        };
      }
    }

    const escapedUploadName = uploadName.replace(/'/g, "\\'");
    const existingFiles = await drive.files.list({
      q: `'${folderId}' in parents and name='${escapedUploadName}' and trashed=false`,
      fields: "files(id)",
      pageSize: 10,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const existingFileId = existingFiles.data.files?.find((file) => file.id)?.id;
    if (existingFileId) {
      await drive.files.update({
        fileId: existingFileId,
        media: { mimeType: "text/plain", body: Readable.from(bytes) },
        fields: "id,name",
        supportsAllDrives: true,
      });
    } else {
      await drive.files.create({
        requestBody: { name: uploadName, parents: [folderId] },
        media: { mimeType: "text/plain", body: Readable.from(bytes) },
        fields: "id,name",
        supportsAllDrives: true,
      });
    }

    return {
      success: true,
      destination: "google-drive",
      message: `Description uploaded to Google Drive as ${uploadName}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Google Drive upload failed";
    if (message.toLowerCase().includes("service accounts do not have storage quota")) {
      return {
        success: false,
        destination: "google-drive",
        message:
          "Google Drive upload failed: target folder appears to be in My Drive while using a service account. Use a Shared Drive folder for GOOGLE_DRIVE_FOLDER_ID (and weekday folders) or reconnect Google Drive OAuth.",
      };
    }

    return {
      success: false,
      destination: "google-drive",
      message,
    };
  }
}

function createAdminSupabaseClient() {
  const url = getRequiredEnv("NEXT_PUBLIC_SUPABASE_URL");
  const serviceRoleKey = getRequiredEnv("SUPABASE_SERVICE_ROLE_KEY");
  return createClient(url, serviceRoleKey);
}

export async function claimEpisodeMedia(payload: {
  producerEmail: string;
  showStartAt: string;
  airingDate: string;
  hasAudio: boolean;
  hasImage: boolean;
  claimToken: string;
}) {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.rpc("claim_episode_media", {
    requested_producer_email: payload.producerEmail,
    requested_show_start_at: payload.showStartAt,
    requested_airing_date: payload.airingDate,
    requested_audio: payload.hasAudio,
    requested_image: payload.hasImage,
    requested_claim_token: payload.claimToken,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data as EpisodeState;
}

export async function saveEpisodeMetadata(payload: {
  producerEmail: string;
  showStartAt: string;
  airingDate: string;
  description: string;
  tags: string[];
}) {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.rpc("save_episode_metadata", {
    requested_producer_email: payload.producerEmail,
    requested_show_start_at: payload.showStartAt,
    requested_airing_date: payload.airingDate,
    requested_description: payload.description,
    requested_tags: payload.tags,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data as EpisodeState;
}

export async function finalizeEpisodeMedia(payload: {
  claimToken: string;
  audioFilename: string;
  imageFilename: string;
  imageObjectKey: string | null;
  audioSuccess: boolean;
  imageSuccess: boolean;
}) {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.rpc("finalize_episode_media", {
    requested_claim_token: payload.claimToken,
    requested_audio_filename: payload.audioFilename,
    requested_image_filename: payload.imageFilename,
    requested_image_object_key: payload.imageObjectKey,
    requested_audio_success: payload.audioSuccess,
    requested_image_success: payload.imageSuccess,
  });

  if (error) {
    throw new Error(error.message);
  }

  return data as EpisodeState;
}

export async function persistSubmissionStatus(payload: PersistPayload) {
  const supabase = createAdminSupabaseClient();

  // Determine Mixcloud readiness
  let mixcloudStatus = "not ready";
  const hasAudio = !!payload.audioFilename;
  const hasImage = !!payload.imageFilename;
  const hasTags = Array.isArray(payload.submittedTags) && payload.submittedTags.length > 0;
  const isContentReady = hasAudio && hasImage && hasTags && payload.ftpStatus === "success" && payload.driveStatus === "success";
  let isAiringPast = false;
  if (payload.airingDate) {
    const now = new Date();
    const airing = new Date(payload.airingDate);
    isAiringPast = now >= airing;
  }
  if (isContentReady && isAiringPast) {
    mixcloudStatus = "ready";
  }
  // You can set to "published" after Mixcloud upload elsewhere
  const baseInsert = {
    producer_profile_id: payload.producerProfileId || null,
    producer_email: payload.producerEmail,
    audio_filename: payload.audioFilename,
    audio_object_key: payload.audioObjectKey || null,
    audio_ftp_folder: payload.audioFilename ? payload.audioFtpFolder || null : null,
    image_filename: payload.imageFilename,
    image_object_key: payload.imageObjectKey || null,
    show_start_at: payload.showStartAt || null,
    airing_date: payload.airingDate || null,
    submitted_description:
      typeof payload.submittedDescription === "string" && payload.submittedDescription.trim()
        ? payload.submittedDescription.trim()
        : null,
    submitted_tags:
      Array.isArray(payload.submittedTags) && payload.submittedTags.length > 0
        ? payload.submittedTags
        : null,
    ftp_status: payload.ftpStatus,
    drive_status: payload.driveStatus,
    centova_status: payload.centovaStatus || null,
    ftp_message: payload.ftpMessage,
    drive_message: payload.driveMessage,
    centova_message: payload.centovaMessage || null,
    mixcloud: mixcloudStatus,
  };

  const existingSubmission = payload.showStartAt
      ? await supabase
        .from("submissions")
        .select("id,audio_filename,audio_object_key,audio_ftp_folder,image_filename,image_object_key")
        .ilike("producer_email", payload.producerEmail)
        .eq("show_start_at", payload.showStartAt)
        .eq("sharing_placeholder", false)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle()
    : { data: null, error: null };

  if (existingSubmission.error) {
    throw new Error(existingSubmission.error.message);
  }

  const persistedValues = existingSubmission.data
    ? {
        ...baseInsert,
        audio_filename: baseInsert.audio_filename || existingSubmission.data.audio_filename,
        audio_object_key: baseInsert.audio_filename
          ? baseInsert.audio_object_key
          : existingSubmission.data.audio_object_key,
        audio_ftp_folder: baseInsert.audio_filename
          ? baseInsert.audio_ftp_folder
          : existingSubmission.data.audio_ftp_folder,
        image_filename: baseInsert.image_filename || existingSubmission.data.image_filename,
        image_object_key: baseInsert.image_filename
          ? baseInsert.image_object_key
          : existingSubmission.data.image_object_key,
      }
    : baseInsert;

  const { error } = existingSubmission.data?.id
    ? await supabase.from("submissions").update(persistedValues).eq("id", existingSubmission.data.id)
    : await supabase.from("submissions").insert(baseInsert);

  const missingCentovaColumns =
    error?.message?.toLowerCase().includes('column "centova_status"') ||
    error?.message?.toLowerCase().includes('column "centova_message"');

  if (missingCentovaColumns) {
    const {
      centova_status: _centovaStatus,
      centova_message: _centovaMessage,
      ...compatibleInsert
    } = baseInsert;
    void _centovaStatus;
    void _centovaMessage;
    const { error: compatibilityError } = await supabase.from("submissions").insert(compatibleInsert);

    if (!compatibilityError) return;
    throw new Error(compatibilityError.message);
  }

  const missingAiringColumns =
    error?.message?.toLowerCase().includes('column "producer_profile_id"') ||
    error?.message?.toLowerCase().includes('column "show_start_at"') ||
    error?.message?.toLowerCase().includes('column "airing_date"') ||
    error?.message?.toLowerCase().includes('column "submitted_tags"') ||
    error?.message?.toLowerCase().includes('column "submitted_description"') ||
    error?.message?.toLowerCase().includes('column "audio_object_key"') ||
    error?.message?.toLowerCase().includes('column "image_object_key"') ||
    error?.message?.toLowerCase().includes('column "audio_ftp_folder"');

  if (missingAiringColumns) {
    const legacyInsert = {
      producer_email: baseInsert.producer_email,
      audio_filename: baseInsert.audio_filename,
      image_filename: baseInsert.image_filename,
      ftp_status: baseInsert.ftp_status,
      drive_status: baseInsert.drive_status,
      ftp_message: baseInsert.ftp_message,
      drive_message: baseInsert.drive_message,
      mixcloud: baseInsert.mixcloud,
    };
    const { error: legacyColumnsError } = await supabase.from("submissions").insert(legacyInsert);

    if (!legacyColumnsError) {
      return;
    }

    throw new Error(legacyColumnsError.message);
  }

  const requiresLegacyTitle =
    error?.message?.toLowerCase().includes('null value in column "title"') ?? false;

  if (requiresLegacyTitle) {
    const { error: legacyError } = await supabase.from("submissions").insert({
      ...baseInsert,
      title: payload.audioFilename,
    });

    if (!legacyError) {
      return;
    }

    throw new Error(legacyError.message);
  }

  if (error) {
    throw new Error(error.message);
  }
}
