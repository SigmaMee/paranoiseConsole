"use client";

import Image from "next/image";
import {
  CSSProperties,
  ChangeEvent,
  DragEvent,
  KeyboardEvent,
  MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { MIXCLOUD_DESCRIPTION_MAX_LENGTH } from "@/lib/submission-limits.mjs";
import {
  ARTWORK_THEME_NAMES,
  createShowArtwork,
  createShowStoryArtwork,
  type ArtworkThemeName,
  type ResidentArtworkProfile,
  type ShowArtworkDetails,
} from "@/lib/show-artwork";

const MAX_AUDIO_BYTES = 900 * 1024 * 1024;
const DEV_MOCK_SUBMISSIONS_AVAILABLE = process.env.NODE_ENV === "development";

const MUSICBRAINZ_GENRE_TAGS = [
  "acid house",
  "acid jazz",
  "afrobeat",
  "ambient",
  "bassline",
  "beat",
  "big beat",
  "boogie",
  "breakbeat",
  "broken beat",
  "chillout",
  "club",
  "dark ambient",
  "deep house",
  "detroit techno",
  "disco",
  "dnb",
  "drone",
  "drum and bass",
  "dub",
  "dubstep",
  "downtempo",
  "ebm",
  "electro",
  "electro house",
  "electronic",
  "experimental",
  "funk",
  "future garage",
  "garage",
  "glitch",
  "goa trance",
  "grime",
  "hard house",
  "hard techno",
  "hardcore",
  "hardstyle",
  "house",
  "idm",
  "industrial",
  "jazz",
  "jungle",
  "leftfield",
  "lo-fi",
  "minimal",
  "minimal techno",
  "neo soul",
  "nu disco",
  "progressive house",
  "psychedelic",
  "psytrance",
  "rave",
  "soul",
  "tech house",
  "techno",
  "trance",
  "tribal",
  "trip hop",
  "uk bass",
  "uk garage",
  "vaporwave",
].sort((first, second) => first.localeCompare(second));

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PresignedFileDescriptor = {
  field: "audio" | "image";
  filename: string;
  contentType: string;
  size: number;
  partSizeBytes?: number;
};

type PresignedFileResult = {
  field: "audio" | "image";
  objectKey: string;
  // Single-part
  presignedUrl?: string;
  // Multipart
  uploadId?: string;
  partUrls?: string[];
  partSize?: number;
};

type PartUploadFailureTelemetry = {
  objectKey: string;
  uploadId: string;
  partNumber: number;
  attempt: number;
  field: "audio" | "image";
  fileName: string;
  fileSize: number;
  chunkSize: number;
  statusCode: number;
  message: string;
  responseBody?: string;
};

type SubmissionFormProps = {
  selectedShowStart: string | null;
  selectedShowEnd: string | null;
  selectedShowTitle: string | null;
  onCancelShow?: () => void;
};

type MultipartUploadOptions = {
  concurrency: number;
  partTimeoutMs: number;
  maxPartAttempts: number;
  modeLabel: "primary" | "adaptive";
};

const PRIMARY_MULTIPART_OPTIONS: MultipartUploadOptions = {
  concurrency: 2,
  partTimeoutMs: 300_000,
  maxPartAttempts: 4,
  modeLabel: "primary",
};

const ADAPTIVE_MULTIPART_OPTIONS: MultipartUploadOptions = {
  concurrency: 1,
  partTimeoutMs: 600_000,
  maxPartAttempts: 3,
  modeLabel: "adaptive",
};

const PRIMARY_PART_SIZE_BYTES = 10 * 1024 * 1024;
const ADAPTIVE_PART_SIZE_BYTES = 5 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createFakeWaveformBars(seedSource: string, totalBars = 72) {
  let seed = 0;
  for (let index = 0; index < seedSource.length; index += 1) {
    seed = (seed * 31 + seedSource.charCodeAt(index)) >>> 0;
  }

  const bars: number[] = [];
  for (let barIndex = 0; barIndex < totalBars; barIndex += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const pseudoRandom = seed / 4294967296;
    const curve = Math.sin(((barIndex + 1) / totalBars) * Math.PI) * 0.35 + 0.65;
    const height = Math.round((0.25 + pseudoRandom * 0.75) * curve * 100);
    bars.push(Math.max(10, Math.min(100, height)));
  }

  return bars;
}

async function fetchResidentArtworkProfile(signal?: AbortSignal) {
  const response = await fetch("/api/submissions/artwork-profile", {
    method: "GET",
    cache: "no-store",
    signal,
  });
  if (response.status === 204) return null;
  if (!response.ok) throw new Error("The resident profile could not be loaded.");
  return (await response.json()) as ResidentArtworkProfile;
}

/**
 * Upload one chunk via a presigned PUT URL, returns the ETag from the response.
 */
function uploadPartToR2(
  chunk: Blob,
  presignedUrl: string,
  timeoutMs: number,
  onPartProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", presignedUrl, true);
    xhr.timeout = timeoutMs;

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || event.total <= 0) return;
      onPartProgress?.(event.loaded, event.total);
    };

    xhr.onerror = () => reject(new Error("Part upload failed due to a network error."));
    xhr.ontimeout = () => reject(new Error("Part upload timed out."));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag") || "";
        onPartProgress?.(chunk.size, chunk.size);
        resolve(etag);
      } else {
        const responseText = (xhr.responseText || "").trim();
        const details = responseText ? ` ${responseText.slice(0, 300)}` : "";
        reject(new Error(`Part upload failed with status ${xhr.status}.${details}`));
      }
    };

    xhr.send(chunk);
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reportPartUploadFailure(telemetry: PartUploadFailureTelemetry) {
  try {
    await fetch("/api/submissions/upload-telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(telemetry),
      keepalive: true,
    });
  } catch {}
}

/**
 * Upload a file to R2 — single-part for small files, multipart for large ones.
 * Reports progress as a value 0–100 via onProgress.
 */
async function uploadFileToR2(
  file: File,
  result: PresignedFileResult,
  onProgress: (percentage: number) => void,
  multipartOptions: MultipartUploadOptions = PRIMARY_MULTIPART_OPTIONS,
): Promise<void> {
  // --- Single-part ---
  if (result.presignedUrl) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", result.presignedUrl!, true);
      xhr.setRequestHeader("Content-Type", file.type);

      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable || event.total <= 0) return;
        onProgress(Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100))));
      };

      xhr.onerror = () => reject(new Error("File upload to storage failed."));
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(100);
          resolve();
        } else {
          reject(new Error(`Storage upload failed with status ${xhr.status}.`));
        }
      };

      xhr.send(file.slice());
    });
  }

  // --- Multipart ---
  if (!result.uploadId || !result.partUrls || !result.partSize) {
    throw new Error("Invalid presign result: missing multipart fields.");
  }

  const { uploadId, partUrls, partSize, objectKey } = result;
  const completedParts: Array<{ PartNumber: number; ETag: string }> = new Array(partUrls.length);
  const bytesUploadedPerPart: number[] = new Array(partUrls.length).fill(0);

  const CONCURRENCY = multipartOptions.concurrency;
  const MAX_PART_ATTEMPTS = multipartOptions.maxPartAttempts;

  for (let batchStart = 0; batchStart < partUrls.length; batchStart += CONCURRENCY) {
    const batchEnd = Math.min(batchStart + CONCURRENCY, partUrls.length);
    const batchIndices = Array.from({ length: batchEnd - batchStart }, (_, k) => batchStart + k);

    await Promise.all(
      batchIndices.map(async (i) => {
        const start = i * partSize;
        const end = Math.min(start + partSize, file.size);
        const chunk = file.slice(start, end);

        let etag = "";
        let lastError: Error | null = null;

        for (let attempt = 1; attempt <= MAX_PART_ATTEMPTS; attempt += 1) {
          try {
            etag = await uploadPartToR2(chunk, partUrls[i], multipartOptions.partTimeoutMs, (loadedBytes) => {
              bytesUploadedPerPart[i] = Math.min(chunk.size, Math.max(0, loadedBytes));
              const totalUploaded = bytesUploadedPerPart.reduce((sum, b) => sum + b, 0);
              onProgress(Math.min(99, Math.round((totalUploaded / file.size) * 100)));
            });
            lastError = null;
            break;
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));

            await reportPartUploadFailure({
              objectKey,
              uploadId,
              partNumber: i + 1,
              attempt,
              field: result.field,
              fileName: file.name,
              fileSize: file.size,
              chunkSize: chunk.size,
              statusCode: -1,
              message: `[${multipartOptions.modeLabel}] ${lastError.message}`,
            });

            if (attempt < MAX_PART_ATTEMPTS) {
              const backoffMs = 1000 * 2 ** (attempt - 1);
              await sleep(backoffMs);
            }
          }
        }

        if (!etag) {
          throw new Error(
            `Part ${i + 1} upload failed after ${MAX_PART_ATTEMPTS} attempts.${lastError ? ` ${lastError.message}` : ""}`,
          );
        }

        completedParts[i] = { PartNumber: i + 1, ETag: etag };
      }),
    );
  }

  // Tell R2 to assemble the parts
  const completeResponse = await fetch("/api/submissions/presign/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ objectKey, uploadId, parts: completedParts }),
  });

  if (!completeResponse.ok) {
    const err = (await completeResponse.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      typeof err.error === "string" ? err.error : "Failed to complete multipart upload.",
    );
  }

  onProgress(100);
}

function isTimeoutLikeUploadError(error: Error) {
  const message = error.message.toLowerCase();
  return message.includes("timed out") || message.includes("timeout");
}

async function requestAdaptiveMultipartPresign(
  field: "audio" | "image",
  file: File,
): Promise<PresignedFileResult> {
  const presignResponse = await fetch("/api/submissions/presign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      files: [
        {
          field,
          filename: file.name,
          contentType: file.type || (field === "audio" ? "audio/mpeg" : "image/jpeg"),
          size: file.size,
          partSizeBytes: ADAPTIVE_PART_SIZE_BYTES,
        },
      ],
    }),
  });

  if (!presignResponse.ok) {
    const errorData = (await presignResponse.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      typeof errorData.error === "string"
        ? errorData.error
        : "Failed to prepare adaptive multipart upload.",
    );
  }

  const data = (await presignResponse.json()) as { files: PresignedFileResult[] };
  const next = data.files?.find((item) => item.field === field);
  if (!next) {
    throw new Error("Adaptive multipart upload URL generation returned no file result.");
  }

  return next;
}

async function uploadFileToR2WithAdaptiveFallback(
  file: File,
  result: PresignedFileResult,
  onProgress: (percentage: number) => void,
): Promise<void> {
  try {
    await uploadFileToR2(file, result, onProgress, PRIMARY_MULTIPART_OPTIONS);
    return;
  } catch (error) {
    const typed = error instanceof Error ? error : new Error(String(error));
    const isMultipart = Boolean(result.uploadId && result.partUrls && result.partSize);
    if (!isMultipart || !isTimeoutLikeUploadError(typed)) {
      throw typed;
    }

    await reportPartUploadFailure({
      objectKey: result.objectKey,
      uploadId: result.uploadId || "",
      partNumber: 0,
      attempt: 0,
      field: result.field,
      fileName: file.name,
      fileSize: file.size,
      chunkSize: result.partSize || 0,
      statusCode: 0,
      message: `[adaptive] fallback triggered after primary failure: ${typed.message}`,
    });
  }

  const adaptiveResult = await requestAdaptiveMultipartPresign(result.field, file);
  await uploadFileToR2(file, adaptiveResult, onProgress, ADAPTIVE_MULTIPART_OPTIONS);

  await reportPartUploadFailure({
    objectKey: adaptiveResult.objectKey,
    uploadId: adaptiveResult.uploadId || "",
    partNumber: 0,
    attempt: 0,
    field: adaptiveResult.field,
    fileName: file.name,
    fileSize: file.size,
    chunkSize: adaptiveResult.partSize || 0,
    statusCode: 0,
    message: "[adaptive] fallback upload completed successfully.",
  });
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function SubmissionForm({ selectedShowStart, selectedShowEnd, selectedShowTitle, onCancelShow }: SubmissionFormProps) {
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [isFallbackArtwork, setIsFallbackArtwork] = useState(false);
  const [isArtworkGenerating, setIsArtworkGenerating] = useState(false);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [persistedImagePreviewUrl, setPersistedImagePreviewUrl] = useState<string | null>(null);
  const [persistedImageFilename, setPersistedImageFilename] = useState<string | null>(null);
  const [persistedAudioFilename, setPersistedAudioFilename] = useState<string | null>(null);
  const [isAudioSubmitted, setIsAudioSubmitted] = useState(false);
  const [isImageSubmitted, setIsImageSubmitted] = useState(false);
  const [isSubmissionComplete, setIsSubmissionComplete] = useState(false);
  const [hasPersistedSubmission, setHasPersistedSubmission] = useState(false);
  const [lastSubmitWasUpdate, setLastSubmitWasUpdate] = useState(false);
  const [isEpisodeLocked, setIsEpisodeLocked] = useState(false);
  const [artworkProfile, setArtworkProfile] = useState<ResidentArtworkProfile | null>(null);
  const [waveformBars, setWaveformBars] = useState<number[]>([]);
  const [audioDuration, setAudioDuration] = useState(0);
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [isAudioPreviewPlaying, setIsAudioPreviewPlaying] = useState(false);
  const [description, setDescription] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagInputValue, setTagInputValue] = useState("");
  const [isTagMenuOpen, setIsTagMenuOpen] = useState(false);
  const [highlightedTagIndex, setHighlightedTagIndex] = useState(0);
  const [isAudioDragging, setIsAudioDragging] = useState(false);
  const [isImageDragging, setIsImageDragging] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [submitAllSuccess, setSubmitAllSuccess] = useState(false);
  const [isMockSubmissionEnabled, setIsMockSubmissionEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  // Two-phase progress: [0–70] uploading files to R2, [70–100] server processing
  const [uploadProgress, setUploadProgress] = useState(0);
  const [progressPhase, setProgressPhase] = useState<"uploading" | "processing" | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const audioPreviewRef = useRef<HTMLAudioElement | null>(null);
  const tagInputRef = useRef<HTMLInputElement | null>(null);
  const submitAllSuccessTimeoutRef = useRef<number | null>(null);
  const residentProfileSourceRef = useRef<File | null>(null);
  const artworkSourceRef = useRef<File | null>(null);
  const artworkSourceNeedsUploadRef = useRef(false);
  const artworkThemeIndexRef = useRef<number | null>(null);
  const manualArtworkSelectionRef = useRef(false);
  const imageSubmittedRef = useRef(false);
  const initialDescriptionRef = useRef("");
  const initialTagsRef = useRef<string[]>([]);

  function resetDraftState(preserveMetadata = false) {
    setAudioFile(null);
    setImageFile(null);
    setIsFallbackArtwork(false);
    setArtworkProfile(null);
    residentProfileSourceRef.current = null;
    artworkSourceRef.current = null;
    artworkSourceNeedsUploadRef.current = false;
    artworkThemeIndexRef.current = null;
    manualArtworkSelectionRef.current = false;
    setIsArtworkGenerating(false);
    if (!preserveMetadata) {
      setDescription("");
      setSelectedTags([]);
    }
    setTagInputValue("");
    setIsTagMenuOpen(false);
    setHighlightedTagIndex(0);
    if (audioInputRef.current) audioInputRef.current.value = "";
    if (imageInputRef.current) imageInputRef.current.value = "";
    if (audioPreviewRef.current) {
      audioPreviewRef.current.pause();
      audioPreviewRef.current.currentTime = 0;
      audioPreviewRef.current.src = "";
      audioPreviewRef.current.load();
    }
    setAudioCurrentTime(0);
    setAudioDuration(0);
    setIsAudioPreviewPlaying(false);
    setIsAudioDragging(false);
    setIsImageDragging(false);
    setUploadProgress(0);
    setProgressPhase(null);
  }

  function clearPersistedImagePreviewUrl() {
    setPersistedImagePreviewUrl((prev) => {
      if (prev) {
        URL.revokeObjectURL(prev);
      }
      return null;
    });
  }

  const generateArtwork = useCallback(
    async (sourceFile: Blob, profile: ResidentArtworkProfile, themeName: ArtworkThemeName) => {
      const details: ShowArtworkDetails = {
        producerName: profile.producerName || "PARANOISE RADIO",
        radioShow: profile.radioShow || selectedShowTitle || "PARANOISE RADIO",
        city: profile.city || "",
        startsAt: selectedShowStart,
        endsAt: selectedShowEnd,
      };
      return createShowArtwork(sourceFile, details, themeName);
    },
    [selectedShowEnd, selectedShowStart, selectedShowTitle],
  );

  const generateStoryArtwork = useCallback(
    async (sourceFile: Blob, profile: ResidentArtworkProfile, themeName: ArtworkThemeName) => {
      const details: ShowArtworkDetails = {
        producerName: profile.producerName || "PARANOISE RADIO",
        radioShow: profile.radioShow || selectedShowTitle || "PARANOISE RADIO",
        city: profile.city || "",
        startsAt: selectedShowStart,
        endsAt: selectedShowEnd,
      };
      return createShowStoryArtwork(sourceFile, details, themeName);
    },
    [selectedShowEnd, selectedShowStart, selectedShowTitle],
  );

  useEffect(() => {
    return () => {
      if (submitAllSuccessTimeoutRef.current !== null) {
        window.clearTimeout(submitAllSuccessTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!errorMessage) return;
    const id = window.setTimeout(() => setErrorMessage(""), 60000);
    return () => window.clearTimeout(id);
  }, [errorMessage]);

  useEffect(() => {
    if (!audioFile) {
      setAudioPreviewUrl(null);
      setAudioDuration(0);
      setAudioCurrentTime(0);
      setIsAudioPreviewPlaying(false);
      return;
    }
    const url = URL.createObjectURL(audioFile);
    setAudioPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [audioFile]);

  useEffect(() => { setHighlightedTagIndex(0); }, [tagInputValue]);

  // Prevent accidental page navigation/refresh during upload
  useEffect(() => {
    if (!isLoading) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
      return "";
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isLoading]);

  useEffect(() => {
    resetDraftState();
    setErrorMessage("");
    setSubmitAllSuccess(false);
    setPersistedAudioFilename(null);
    setPersistedImageFilename(null);
    setIsAudioSubmitted(false);
    setIsImageSubmitted(false);
    setIsSubmissionComplete(false);
    setHasPersistedSubmission(false);
    setLastSubmitWasUpdate(false);
    setIsEpisodeLocked(false);
    initialDescriptionRef.current = "";
    initialTagsRef.current = [];
    imageSubmittedRef.current = false;

    clearPersistedImagePreviewUrl();

    if (!selectedShowStart) {
      return;
    }

    const controller = new AbortController();

    const loadPersistedShowState = async () => {
      try {
        const response = await fetch(
          `/api/submissions/show-state?showStart=${encodeURIComponent(selectedShowStart)}`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (!response.ok) {
          return false;
        }

        const payload = (await response.json().catch(() => null)) as {
          description?: string | null;
          tags?: string[];
          audioFilename?: string | null;
          imageFilename?: string | null;
          audioSubmitted?: boolean;
          imageSubmitted?: boolean;
          completed?: boolean;
          submitted?: boolean;
          locked?: boolean;
        } | null;

        const audioSubmitted = payload?.audioSubmitted === true;
        const imageSubmitted = payload?.imageSubmitted === true;
        setPersistedAudioFilename(payload?.audioFilename || null);
        setPersistedImageFilename(payload?.imageFilename || null);
        setIsAudioSubmitted(audioSubmitted);
        setIsImageSubmitted(imageSubmitted);
        setIsSubmissionComplete(payload?.completed === true);
        setHasPersistedSubmission(payload?.submitted === true);
        setIsEpisodeLocked(payload?.locked === true);
        imageSubmittedRef.current = imageSubmitted;

        const persistedDescription = typeof payload?.description === "string" ? payload.description : "";
        const persistedTags = Array.isArray(payload?.tags)
          ? payload.tags
            .filter((tag): tag is string => typeof tag === "string")
            .map((tag) => tag.trim().toLowerCase())
            .filter(Boolean)
            .slice(0, 5)
          : [];
        setDescription(persistedDescription);
        setSelectedTags(persistedTags);
        initialDescriptionRef.current = persistedDescription.trim();
        initialTagsRef.current = persistedTags;
        return audioSubmitted
          || Boolean(payload?.description?.trim())
          || Boolean(payload?.tags?.length);
      } catch {
        // silent: persisted state is optional
        return false;
      }
    };

    const loadPersistedCoverPreview = async () => {
      try {
        const response = await fetch(
          `/api/submissions/cover-preview?showStart=${encodeURIComponent(selectedShowStart)}`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (!response.ok || response.status === 204) {
          return;
        }

        const blob = await response.blob();
        if (!blob || blob.size === 0) {
          return;
        }

        const objectUrl = URL.createObjectURL(blob);
        const persistedTheme = response.headers.get("X-Artwork-Theme");
        if (persistedTheme && ARTWORK_THEME_NAMES.includes(persistedTheme as ArtworkThemeName)) {
          artworkThemeIndexRef.current = ARTWORK_THEME_NAMES.indexOf(persistedTheme as ArtworkThemeName);
        }
        setPersistedImagePreviewUrl((prev) => {
          if (prev) {
            URL.revokeObjectURL(prev);
          }
          return objectUrl;
        });
      } catch {
        // silent: preview is optional
      }
    };

    const loadResidentFallbackArtwork = async () => {
      setIsArtworkGenerating(true);
      try {
        const profile = await fetchResidentArtworkProfile(controller.signal);
        if (!profile) return;
        setArtworkProfile(profile);
        if (!profile.profilePictureUrl) return;

        const imageResponse = await fetch(profile.profilePictureUrl, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!imageResponse.ok || imageResponse.status === 204) return;
        const imageBlob = await imageResponse.blob();
        if (!imageBlob.size || !imageBlob.type.startsWith("image/")) return;
        const sourceFile = new File([imageBlob], "resident-profile-picture", {
          type: imageBlob.type,
        });
        residentProfileSourceRef.current = sourceFile;
        if (manualArtworkSelectionRef.current || imageSubmittedRef.current) return;

        const themeIndex = Math.floor(Math.random() * ARTWORK_THEME_NAMES.length);
        const generatedArtwork = await generateArtwork(sourceFile, profile, ARTWORK_THEME_NAMES[themeIndex]);
        if (!manualArtworkSelectionRef.current && !imageSubmittedRef.current) {
          artworkSourceRef.current = sourceFile;
          artworkThemeIndexRef.current = themeIndex;
          setImageFile(generatedArtwork);
          setIsFallbackArtwork(true);
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        // Profile artwork is a fallback; manual cover selection remains available.
      } finally {
        setIsArtworkGenerating(false);
      }
    };

    void (async () => {
      const shouldLoadResidentFallback = await loadPersistedShowState();
      await Promise.all([
        loadPersistedCoverPreview(),
        imageSubmittedRef.current || !shouldLoadResidentFallback
          ? Promise.resolve()
          : loadResidentFallbackArtwork(),
      ]);
    })();

    return () => {
      controller.abort();
    };
  }, [generateArtwork, selectedShowEnd, selectedShowStart, selectedShowTitle]);

  useEffect(() => {
    return () => {
      clearPersistedImagePreviewUrl();
    };
  }, []);

  const normalizedTagInput = tagInputValue.trim().toLowerCase();
  const filteredTagSuggestions = MUSICBRAINZ_GENRE_TAGS.filter(
    (tag) =>
      !selectedTags.includes(tag) &&
      (normalizedTagInput.length === 0 || tag.includes(normalizedTagInput)),
  ).slice(0, 8);

  function addTag(rawValue: string) {
    const normalized = rawValue.trim().toLowerCase().replace(/\s+/g, " ");
    if (!normalized) return;
    if (selectedTags.includes(normalized)) { setTagInputValue(""); return; }
    if (selectedTags.length >= 5) { setErrorMessage("You can add up to 5 tags."); return; }
    setSelectedTags((prev) => [...prev, normalized]);
    setTagInputValue("");
    setIsTagMenuOpen(false);
  }

  function removeTag(tagToRemove: string) {
    setSelectedTags((prev) => prev.filter((t) => t !== tagToRemove));
  }

  function onTagInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!filteredTagSuggestions.length) return;
      setIsTagMenuOpen(true);
      setHighlightedTagIndex((prev) => Math.min(filteredTagSuggestions.length - 1, prev + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!filteredTagSuggestions.length) return;
      setHighlightedTagIndex((prev) => Math.max(0, prev - 1));
      return;
    }
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      const suggestion = filteredTagSuggestions[highlightedTagIndex];
      if (isTagMenuOpen && suggestion) addTag(suggestion);
      else addTag(tagInputValue);
      return;
    }
    if (event.key === "Backspace" && !tagInputValue && selectedTags.length > 0) {
      event.preventDefault();
      removeTag(selectedTags[selectedTags.length - 1]);
      return;
    }
    if (event.key === "Escape") setIsTagMenuOpen(false);
  }

  useEffect(() => {
    if (!imageFile) { setImagePreviewUrl(null); return; }
    const url = URL.createObjectURL(imageFile);
    setImagePreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [imageFile]);

  useEffect(() => {
    if (!audioFile && !persistedAudioFilename) { setWaveformBars([]); return; }
    const seed = audioFile
      ? `${audioFile.name}-${audioFile.size}-${audioFile.lastModified}`
      : persistedAudioFilename || "submitted-audio";
    setWaveformBars(createFakeWaveformBars(seed));
  }, [audioFile, persistedAudioFilename]);

  function onAudioInputChange(event: ChangeEvent<HTMLInputElement>) {
    setAudioFile(event.target.files?.[0] ?? null);
  }

  async function setArtworkSource(sourceFile: File | null, isManualSelection = true) {
    if (!sourceFile) return;
    if (!sourceFile.type.startsWith("image/")) {
      setErrorMessage("Cover must be a standard image file type.");
      return;
    }
    setIsArtworkGenerating(true);
    setErrorMessage("");
    if (isManualSelection) manualArtworkSelectionRef.current = true;
    try {
      const profile = artworkProfile || await fetchResidentArtworkProfile();
      if (!profile) throw new Error("The resident profile could not be loaded for the artwork tag.");
      setArtworkProfile(profile);
      const themeIndex = Math.floor(Math.random() * ARTWORK_THEME_NAMES.length);
      const generatedArtwork = await generateArtwork(sourceFile, profile, ARTWORK_THEME_NAMES[themeIndex]);
      artworkSourceRef.current = sourceFile;
      artworkSourceNeedsUploadRef.current = isManualSelection;
      artworkThemeIndexRef.current = themeIndex;
      setImageFile(generatedArtwork);
      setIsFallbackArtwork(!isManualSelection);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "The artwork could not be generated.");
    } finally {
      setIsArtworkGenerating(false);
    }
  }

  function onImageInputChange(event: ChangeEvent<HTMLInputElement>) {
    void setArtworkSource(event.target.files?.[0] ?? null);
  }

  function onAudioDragOver(event: DragEvent<HTMLDivElement>) { event.preventDefault(); setIsAudioDragging(true); }
  function onAudioDragLeave(event: DragEvent<HTMLDivElement>) { event.preventDefault(); setIsAudioDragging(false); }
  function onImageDragOver(event: DragEvent<HTMLDivElement>) { event.preventDefault(); setIsImageDragging(true); }
  function onImageDragLeave(event: DragEvent<HTMLDivElement>) { event.preventDefault(); setIsImageDragging(false); }

  function onAudioDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault(); setIsAudioDragging(false);
    setAudioFile(event.dataTransfer.files?.[0] ?? null);
  }

  function onImageDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault(); setIsImageDragging(false);
    void setArtworkSource(event.dataTransfer.files?.[0] ?? null);
  }

  function openAudioPicker() { audioInputRef.current?.click(); }
  function openImagePicker() {
    if (!imageInputRef.current) return;
    imageInputRef.current.value = "";
    imageInputRef.current.click();
  }

  function onDropzoneKeyDown(event: KeyboardEvent<HTMLDivElement>, openPicker: () => void) {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openPicker(); }
  }

  function clearAudioFile(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault(); event.stopPropagation();
    if (audioPreviewRef.current) { audioPreviewRef.current.pause(); audioPreviewRef.current.currentTime = 0; }
    setAudioFile(null); setAudioCurrentTime(0); setAudioDuration(0); setIsAudioPreviewPlaying(false);
    if (audioInputRef.current) audioInputRef.current.value = "";
  }

  function clearImageFile(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault(); event.stopPropagation();
    manualArtworkSelectionRef.current = false;
    if (isImageSubmitted && persistedImagePreviewUrl) {
      artworkSourceRef.current = null;
      artworkThemeIndexRef.current = null;
      setImageFile(null);
      setIsFallbackArtwork(false);
      if (imageInputRef.current) imageInputRef.current.value = "";
      return;
    }
    const fallbackSource = residentProfileSourceRef.current;
    if (fallbackSource && artworkProfile) {
      void setArtworkSource(fallbackSource, false);
    } else {
      artworkSourceRef.current = null;
      artworkThemeIndexRef.current = null;
      setImageFile(null);
      setIsFallbackArtwork(false);
    }
    if (imageInputRef.current) imageInputRef.current.value = "";
  }

  async function changeArtworkColor(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    let sourceFile = artworkSourceRef.current;
    if (isArtworkGenerating || isLoading) return;

    setIsArtworkGenerating(true);
    setErrorMessage("");
    try {
      let profile = artworkProfile;
      if (!sourceFile && persistedImagePreviewUrl && selectedShowStart) {
        const [sourceResponse, loadedProfile] = await Promise.all([
          fetch(`/api/submissions/artwork-source?showStart=${encodeURIComponent(selectedShowStart)}`, {
            method: "GET",
            cache: "no-store",
          }),
          profile ? Promise.resolve(profile) : fetchResidentArtworkProfile(),
        ]);
        if (sourceResponse.ok && sourceResponse.status !== 204) {
          const sourceBlob = await sourceResponse.blob();
          if (sourceBlob.size && sourceBlob.type.startsWith("image/")) {
            sourceFile = new File([sourceBlob], "artwork-source", { type: sourceBlob.type });
            artworkSourceRef.current = sourceFile;
            artworkSourceNeedsUploadRef.current = false;
          }
        }
        if (loadedProfile) {
          profile = loadedProfile;
          setArtworkProfile(loadedProfile);
        }
      }
      if (sourceFile && profile) {
        const currentThemeIndex = artworkThemeIndexRef.current ?? 0;
        const nextThemeIndex = (currentThemeIndex + 1) % ARTWORK_THEME_NAMES.length;
        const generatedArtwork = await generateArtwork(
          sourceFile,
          profile,
          ARTWORK_THEME_NAMES[nextThemeIndex],
        );
        artworkThemeIndexRef.current = nextThemeIndex;
        setImageFile(generatedArtwork);
      } else {
        throw new Error(
          persistedImagePreviewUrl
            ? "Replace this artwork once to store its source image before changing colors."
            : "The artwork source could not be loaded.",
        );
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "The artwork color could not be changed.");
    } finally {
      setIsArtworkGenerating(false);
    }
  }

  function downloadArtwork(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    const artworkUrl = imagePreviewUrl || persistedImagePreviewUrl;
    if (!artworkUrl) return;
    const anchor = document.createElement("a");
    anchor.href = artworkUrl;
    anchor.download = imageFile?.name || persistedImageFilename || "show-artwork.jpg";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  function toggleAudioPreviewPlayback() {
    if (!audioPreviewRef.current) return;
    if (audioPreviewRef.current.paused) { void audioPreviewRef.current.play(); setIsAudioPreviewPlaying(true); }
    else { audioPreviewRef.current.pause(); setIsAudioPreviewPlaying(false); }
  }

  function onAudioPreviewMetadataLoaded() {
    if (!audioPreviewRef.current) return;
    setAudioDuration(Number.isFinite(audioPreviewRef.current.duration) ? audioPreviewRef.current.duration : 0);
  }

  function onAudioPreviewTimeUpdate() {
    if (!audioPreviewRef.current) return;
    setAudioCurrentTime(audioPreviewRef.current.currentTime);
  }

  function onAudioSeekChange(event: ChangeEvent<HTMLInputElement>) {
    if (!audioPreviewRef.current) return;
    const nextTime = Number(event.target.value);
    audioPreviewRef.current.currentTime = nextTime;
    setAudioCurrentTime(nextTime);
  }

  function onWaveformClick(event: MouseEvent<HTMLDivElement>) {
    if (!audioPreviewRef.current || audioDuration <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const nextTime = ratio * audioDuration;
    audioPreviewRef.current.currentTime = nextTime;
    setAudioCurrentTime(nextTime);
  }

  function formatSeconds(seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
    const totalSeconds = Math.floor(seconds);
    const minutes = Math.floor(totalSeconds / 60);
    const remaining = totalSeconds % 60;
    return `${minutes}:${String(remaining).padStart(2, "0")}`;
  }

  function validate() {
    const hasAudio = Boolean(audioFile) || isAudioSubmitted;
    const hasImage = Boolean(imageFile && !isFallbackArtwork) || isImageSubmitted;
    const hasDescription = Boolean(description.trim());
    const hasTags = selectedTags.length > 0;

    if (isEpisodeLocked) {
      return "This episode has been published or archived and can no longer be edited.";
    }

    if (!hasAudio && !hasImage && !hasDescription && !hasTags) {
      return "Add at least one of audio, cover image, show description, or tags.";
    }

    if (description.length > MIXCLOUD_DESCRIPTION_MAX_LENGTH) {
      return `Description cannot exceed ${MIXCLOUD_DESCRIPTION_MAX_LENGTH} characters.`;
    }

    if (audioFile) {
      const isMp3 = audioFile.type === "audio/mpeg" || audioFile.name.toLowerCase().endsWith(".mp3");
      if (!isMp3) return "Audio must be an MP3 file.";
      if (audioFile.size > MAX_AUDIO_BYTES) return "Audio exceeds 900 MB maximum size.";
    }

    if (imageFile && !imageFile.type.startsWith("image/")) {
      return "Cover must be a standard image file type.";
    }

    if (!hasImage && !hasAudio) {
      return artworkProfile?.profilePictureUrl
        ? "The resident profile picture could not be prepared. Try again or add a cover image."
        : "Add a cover image because the resident profile does not have a profile picture.";
    }

    return null;
  }

  function completeSuccessfulSubmission(isUpdate: boolean, explicitImageFile: File | null) {
    setSubmitAllSuccess(true);
    setLastSubmitWasUpdate(isUpdate);
    const audioNowSubmitted = isAudioSubmitted || Boolean(audioFile);
    const imageNowSubmitted = isImageSubmitted || Boolean(explicitImageFile);
    if (audioFile) {
      setPersistedAudioFilename(audioFile.name);
      setIsAudioSubmitted(true);
    }
    if (explicitImageFile) {
      setIsImageSubmitted(true);
      imageSubmittedRef.current = true;
      setPersistedImageFilename(explicitImageFile.name);
      const persistedPreview = URL.createObjectURL(explicitImageFile);
      setPersistedImagePreviewUrl((previousPreview) => {
        if (previousPreview) URL.revokeObjectURL(previousPreview);
        return persistedPreview;
      });
    }
    initialDescriptionRef.current = description.trim();
    initialTagsRef.current = selectedTags;
    setHasPersistedSubmission(true);
    if (audioNowSubmitted && imageNowSubmitted) setIsSubmissionComplete(true);
    if (submitAllSuccessTimeoutRef.current !== null) {
      window.clearTimeout(submitAllSuccessTimeoutRef.current);
    }
    submitAllSuccessTimeoutRef.current = window.setTimeout(() => {
      setSubmitAllSuccess(false);
      submitAllSuccessTimeoutRef.current = null;
    }, 60000);
  }

  async function onSubmit() {
    setErrorMessage("");

    const validationError = validate();
    if (validationError) { setErrorMessage(validationError); return; }

    const isUpdate = hasPersistedSubmission;
    const explicitImageFile = isFallbackArtwork ? null : imageFile;

    if (isMockSubmissionActive) {
      setIsLoading(true);
      setUploadProgress(100);
      setProgressPhase("processing");
      completeSuccessfulSubmission(isUpdate, explicitImageFile);
      setIsLoading(false);
      resetDraftState(true);
      return;
    }

    setIsLoading(true);
    setUploadProgress(0);
    setProgressPhase("uploading");
    let storyArtworkFile: File | null = null;
    const artworkSourceFile = explicitImageFile && artworkSourceNeedsUploadRef.current
      ? artworkSourceRef.current
      : null;

    const storySource = artworkSourceRef.current;
    const storyThemeIndex = artworkThemeIndexRef.current;
    if (storySource && artworkProfile && storyThemeIndex !== null) {
      try {
        storyArtworkFile = await generateStoryArtwork(
          storySource,
          artworkProfile,
          ARTWORK_THEME_NAMES[storyThemeIndex],
        );
      } catch (error) {
        console.warn("Story artwork could not be generated; submission will continue.", error);
      }
    }

    try {
      // -----------------------------------------------------------------------
      // Step 1 — Request presigned URLs for any files that need uploading
      // -----------------------------------------------------------------------
      const filesToPresign: PresignedFileDescriptor[] = [];
      if (audioFile) {
        filesToPresign.push({
          field: "audio",
          filename: audioFile.name,
          contentType: audioFile.type || "audio/mpeg",
          size: audioFile.size,
          partSizeBytes: PRIMARY_PART_SIZE_BYTES,
        });
      }
      if (explicitImageFile) {
        filesToPresign.push({
          field: "image",
          filename: explicitImageFile.name,
          contentType: explicitImageFile.type || "image/jpeg",
          size: explicitImageFile.size,
          partSizeBytes: PRIMARY_PART_SIZE_BYTES,
        });
      }

      let presignedFiles: PresignedFileResult[] = [];

      if (filesToPresign.length > 0) {
        const presignResponse = await fetch("/api/submissions/presign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: filesToPresign }),
        });

        if (!presignResponse.ok) {
          const errorData = (await presignResponse.json().catch(() => ({}))) as Record<string, unknown>;
          throw new Error(
            typeof errorData.error === "string" ? errorData.error : "Failed to prepare upload.",
          );
        }

        const presignData = (await presignResponse.json()) as { files: PresignedFileResult[] };
        presignedFiles = presignData.files;
      }

      let storyResult: PresignedFileResult | undefined;
      let artworkSourceResult: PresignedFileResult | undefined;
      if (artworkSourceFile) {
        const sourcePresignResponse = await fetch("/api/submissions/presign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            files: [{
              field: "image",
              filename: artworkSourceFile.name,
              contentType: artworkSourceFile.type || "image/jpeg",
              size: artworkSourceFile.size,
              partSizeBytes: PRIMARY_PART_SIZE_BYTES,
            }],
          }),
        });
        if (!sourcePresignResponse.ok) {
          const errorData = (await sourcePresignResponse.json().catch(() => ({}))) as Record<string, unknown>;
          throw new Error(
            typeof errorData.error === "string" ? errorData.error : "Failed to prepare artwork source upload.",
          );
        }
        const sourcePresignData = (await sourcePresignResponse.json()) as { files: PresignedFileResult[] };
        artworkSourceResult = sourcePresignData.files[0];
      }

      if (storyArtworkFile) {
        const storyPresignResponse = await fetch("/api/submissions/presign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            files: [{
              field: "image",
              filename: storyArtworkFile.name,
              contentType: storyArtworkFile.type || "image/jpeg",
              size: storyArtworkFile.size,
              partSizeBytes: PRIMARY_PART_SIZE_BYTES,
            }],
          }),
        });
        if (storyPresignResponse.ok) {
          const storyPresignData = (await storyPresignResponse.json()) as { files: PresignedFileResult[] };
          storyResult = storyPresignData.files[0];
        } else {
          console.warn("Story artwork upload could not be prepared; submission will continue.");
          storyArtworkFile = null;
        }
      }

      // -----------------------------------------------------------------------
      // Step 2 — Upload files directly to R2 via presigned PUT URLs
      //           Progress covers 0–70% of the visible progress bar.
      // -----------------------------------------------------------------------
      const audioResult = presignedFiles.find((f) => f.field === "audio");
      const imageResult = presignedFiles.find((f) => f.field === "image");

      // Track per-file progress and blend into a single [0–70] range
      let audioProgress = audioFile ? 0 : 100;
      let imageProgress = explicitImageFile ? 0 : 100;

      function blendedProgress() {
        const fileCount = (audioFile ? 1 : 0) + (explicitImageFile ? 1 : 0);
        if (fileCount === 0) return 70;
        const avg = (audioProgress + imageProgress) / (fileCount === 2 ? 2 : 1);
        // If only one file, the other slot is already 100 so the average is just that file
        const combined = fileCount === 2
          ? (audioProgress + imageProgress) / 2
          : audioFile ? audioProgress : imageProgress;
        void avg; // unused when using combined
        return Math.round(combined * 0.7);
      }

      const uploads: Promise<void>[] = [];

      if (audioFile && audioResult) {
        uploads.push(
          uploadFileToR2WithAdaptiveFallback(audioFile, audioResult, (pct) => {
            audioProgress = pct;
            setUploadProgress(blendedProgress());
          }),
        );
      }

      if (explicitImageFile && imageResult) {
        uploads.push(
          uploadFileToR2WithAdaptiveFallback(explicitImageFile, imageResult, (pct) => {
            imageProgress = pct;
            setUploadProgress(blendedProgress());
          }),
        );
      }

      if (artworkSourceFile && artworkSourceResult) {
        uploads.push(
          uploadFileToR2WithAdaptiveFallback(artworkSourceFile, artworkSourceResult, () => undefined),
        );
      }

      if (storyArtworkFile && storyResult) {
        uploads.push(
          uploadFileToR2WithAdaptiveFallback(storyArtworkFile, storyResult, () => undefined)
            .catch((error) => {
              console.warn("Story artwork upload failed; submission will continue.", error);
              storyArtworkFile = null;
              storyResult = undefined;
            }),
        );
      }

      await Promise.all(uploads);

      // -----------------------------------------------------------------------
      // Step 3 — POST metadata + R2 object keys to the submissions API
      //           (small JSON payload, no files — never hits Vercel's limit)
      // -----------------------------------------------------------------------
      setProgressPhase("processing");
      setUploadProgress(70);

      const submissionBody: Record<string, unknown> = {
        uploadType: "all",
        description: description.trim(),
        tags: selectedTags,
        selectedShowStart: selectedShowStart ?? undefined,
        selectedShowTitle: selectedShowTitle ?? undefined,
        audioObjectKey: audioResult?.objectKey,
        audioFilename: audioFile?.name,
        audioContentType: audioFile?.type,
        audioSize: audioFile?.size,
        imageObjectKey: imageResult?.objectKey,
        imageFilename: explicitImageFile?.name,
        imageContentType: explicitImageFile?.type,
        artworkSourceObjectKey: artworkSourceResult?.objectKey,
        artworkSourceFilename: artworkSourceFile?.name,
        artworkSourceContentType: artworkSourceFile?.type,
        artworkTheme: artworkThemeIndexRef.current === null
          ? undefined
          : ARTWORK_THEME_NAMES[artworkThemeIndexRef.current],
        storyObjectKey: storyArtworkFile ? storyResult?.objectKey : undefined,
        storyFilename: storyArtworkFile?.name,
        storyContentType: storyArtworkFile?.type,
      };

      // Animate progress 70 → 99 while the server processes.
      // Past 88% the step shrinks to avoid a hard freeze at a fixed ceiling.
      const processingInterval = window.setInterval(() => {
        setUploadProgress((prev) => prev < 88 ? Math.min(88, prev + 1) : Math.min(99, prev + 0.3));
      }, 400);

      let submissionStatus: number;
      let submissionData: unknown;

      try {
        const submissionResponse = await fetch("/api/submissions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(submissionBody),
        });
        submissionStatus = submissionResponse.status;
        submissionData = await submissionResponse.json().catch(() => null);
      } finally {
        window.clearInterval(processingInterval);
      }

      setUploadProgress(100);

      const typed =
        typeof submissionData === "object" && submissionData !== null
          ? (submissionData as Record<string, unknown>)
          : {};
      const ftpObj =
        typeof typed.ftp === "object" && typed.ftp !== null
          ? (typed.ftp as Record<string, unknown>)
          : null;
      const driveObj =
        typeof typed.drive === "object" && typed.drive !== null
          ? (typed.drive as Record<string, unknown>)
          : null;

      const ftpMessage = typeof ftpObj?.message === "string" ? `FTP: ${ftpObj.message}` : null;
      const driveMessage = typeof driveObj?.message === "string" ? `Drive: ${driveObj.message}` : null;

      const isSuccessStatus = submissionStatus >= 200 && submissionStatus < 300;
      if (!isSuccessStatus && submissionStatus !== 207) {
        const msg = typeof typed.error === "string" ? typed.error : "Submission failed.";
        setErrorMessage(msg);
        return;
      }

      if (submissionStatus === 207 || typed.success === false) {
        setErrorMessage(
          ["Submission completed with partial failure.", ftpMessage, driveMessage]
            .filter((v): v is string => Boolean(v))
            .join(" "),
        );
        return;
      }

      completeSuccessfulSubmission(isUpdate, explicitImageFile);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message || "Submission failed unexpectedly." : "Submission failed unexpectedly.",
      );
    } finally {
      setIsLoading(false);
      resetDraftState(true);
    }
  }

  const monogramProgressStyle = {
    "--upload-fill": String(uploadProgress / 100),
  } as CSSProperties;

  const playedWaveformBars =
    waveformBars.length > 0 && audioDuration > 0
      ? Math.min(waveformBars.length, Math.max(0, Math.round((audioCurrentTime / audioDuration) * waveformBars.length)))
      : 0;
  const activeCoverPreviewUrl = imagePreviewUrl || persistedImagePreviewUrl;
  const activeAudioPreviewUrl = audioPreviewUrl || (
    isAudioSubmitted && selectedShowStart
      ? `/api/submissions/audio-preview?showStart=${encodeURIComponent(selectedShowStart)}`
      : null
  );
  const hasUnsavedChanges = Boolean(
    audioFile
    || (imageFile && !isFallbackArtwork)
    || description.trim() !== initialDescriptionRef.current
    || selectedTags.join("\u0000") !== initialTagsRef.current.join("\u0000"),
  );
  const isMockSubmissionActive = DEV_MOCK_SUBMISSIONS_AVAILABLE && isMockSubmissionEnabled;

  useEffect(() => {
    if (hasUnsavedChanges) setSubmitAllSuccess(false);
  }, [hasUnsavedChanges]);

  return (
    <form className="form submission-form" onSubmit={(event) => event.preventDefault()}>
      {isLoading ? (
        <div className="upload-progress-panel" aria-live="polite">
          <div className="upload-progress-monogram" style={monogramProgressStyle}>
            <div className="upload-progress-fill" />
          </div>
          <p className="upload-progress-value">{Math.round(uploadProgress)}%</p>
          {progressPhase === "processing" || uploadProgress >= 100 ? (
            <p className="upload-progress-phase">
              {uploadProgress >= 88
                ? "Scheduling your broadcast…"
                : uploadProgress >= 80
                  ? "Uploading to FTP…"
                  : "Saving your show…"}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <div className="submission-grid">
            <div className="submission-column submission-column-cover">
              <div className="field-label-row">
                <label className="field-label" htmlFor="show-cover">
                  Show artwork
                </label>
              </div>
              {!activeCoverPreviewUrl && !isImageSubmitted ? (
                <div
                  className={`upload-zone upload-zone-square ${isImageDragging ? "upload-zone-dragging" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={openImagePicker}
                  onKeyDown={(event) => onDropzoneKeyDown(event, openImagePicker)}
                  onDragOver={onImageDragOver}
                  onDragLeave={onImageDragLeave}
                  onDrop={onImageDrop}
                  aria-label="Upload cover image"
                >
                  <Image
                    src="/branding/monogram-white.png"
                    alt=""
                    width={790}
                    height={722}
                    className="cover-dropzone-monogram"
                    aria-hidden
                  />
                  <p className="upload-zone-primary">
                    {isArtworkGenerating ? "Creating your artwork…" : "Drag and drop your show photo here"}
                  </p>
                  <p className="upload-zone-secondary">Console will crop it and apply the Paranoise template</p>
                </div>
              ) : null}
              {!activeCoverPreviewUrl && isImageSubmitted ? (
                <div
                  className="cover-preview-card"
                  aria-label="Submitted show artwork"
                >
                  <p className="upload-zone-primary">Artwork submitted</p>
                  {!isEpisodeLocked ? (
                    <div className="cover-preview-actions">
                      <button className="btn-tertiary" type="button" onClick={openImagePicker}>
                        Replace artwork
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <input
                ref={imageInputRef}
                id="show-cover"
                className="upload-input-hidden"
                type="file"
                accept="image/*"
                onChange={onImageInputChange}
                disabled={isEpisodeLocked}
              />
              {activeCoverPreviewUrl ? (
                <div
                  className="cover-preview-card"
                  aria-label="Submitted show artwork"
                >
                  <Image
                    className="cover-preview-image"
                    src={activeCoverPreviewUrl}
                    alt="Generated show artwork preview"
                    width={800}
                    height={800}
                    unoptimized
                  />
                  {!isEpisodeLocked ? <div className="cover-preview-actions">
                    <button className="btn-tertiary" type="button" onClick={downloadArtwork}>
                      Download artwork
                    </button>
                    <button
                      className="btn-tertiary"
                      type="button"
                      onClick={changeArtworkColor}
                      disabled={isArtworkGenerating || isLoading}
                    >
                      Change color
                    </button>
                    {imagePreviewUrl && !isImageSubmitted ? (
                      <button className="btn-tertiary" type="button" onClick={clearImageFile}>
                        Remove artwork
                      </button>
                    ) : (
                      <button className="btn-tertiary" type="button" onClick={openImagePicker}>
                        Replace artwork
                      </button>
                    )}
                  </div> : null}
                </div>
              ) : null}
            </div>

            <div className="submission-column submission-column-meta">
              <div className="submission-block submission-audio-block">
                <div className="field-label-row">
                  <label className="field-label" htmlFor="show-audio">
                    Audio
                  </label>
                  <span className="field-label-helper">MP3 320KBPS 120&apos; MAX</span>
                </div>
                {!audioFile && !isAudioSubmitted ? (
                  <div
                    className={`upload-zone ${isAudioDragging ? "upload-zone-dragging" : ""}`}
                    role="button"
                    tabIndex={0}
                    onClick={openAudioPicker}
                    onKeyDown={(event) => onDropzoneKeyDown(event, openAudioPicker)}
                    onDragOver={onAudioDragOver}
                    onDragLeave={onAudioDragLeave}
                    onDrop={onAudioDrop}
                    aria-label="Upload audio file"
                  >
                    <p className="upload-zone-primary">Drag and drop your MP3 here</p>
                    <p className="upload-zone-secondary">or click to upload</p>
                  </div>
                ) : null}
                <input
                  ref={audioInputRef}
                  id="show-audio"
                  className="upload-input-hidden"
                  type="file"
                  accept=".mp3,audio/mpeg"
                  onChange={onAudioInputChange}
                  disabled={isEpisodeLocked}
                />
                {activeAudioPreviewUrl ? (
                  <div className="audio-preview-card">
                    <audio
                      ref={audioPreviewRef}
                      src={activeAudioPreviewUrl}
                      preload="metadata"
                      onLoadedMetadata={onAudioPreviewMetadataLoaded}
                      onTimeUpdate={onAudioPreviewTimeUpdate}
                      onPlay={() => setIsAudioPreviewPlaying(true)}
                      onPause={() => setIsAudioPreviewPlaying(false)}
                      onEnded={() => setIsAudioPreviewPlaying(false)}
                    />
                    <div className="audio-preview-main">
                      <button
                        type="button"
                        className="audio-preview-icon"
                        onClick={toggleAudioPreviewPlayback}
                        aria-label={isAudioPreviewPlaying ? "Pause preview" : "Play preview"}
                      >
                        {isAudioPreviewPlaying ? "❚❚" : "▶"}
                      </button>
                      <div className="audio-preview-track">
                        <div className="audio-waveform" onClick={onWaveformClick} role="presentation">
                          {(waveformBars.length > 0 ? waveformBars : Array.from({ length: 72 }, () => 12)).map(
                            (barHeight, index) => (
                              <span
                                key={`${barHeight}-${index}`}
                                className={`audio-waveform-bar ${index < playedWaveformBars ? "audio-waveform-bar-played" : ""}`}
                                style={{ height: `${barHeight}%` }}
                              />
                            ),
                          )}
                        </div>
                        <input
                          type="range"
                          className="audio-seek"
                          min={0}
                          max={audioDuration > 0 ? audioDuration : 0}
                          step={0.1}
                          value={audioCurrentTime}
                          onChange={onAudioSeekChange}
                          disabled={audioDuration <= 0}
                          aria-label="Seek audio preview"
                        />
                        <span className="audio-preview-time">
                          {formatSeconds(audioCurrentTime)} / {formatSeconds(audioDuration)}
                        </span>
                      </div>
                    </div>
                    {isAudioSubmitted && !audioFile ? (
                      <>
                        {persistedAudioFilename ? (
                          <p className="upload-zone-secondary">{persistedAudioFilename}</p>
                        ) : null}
                        {!isEpisodeLocked ? (
                          <button className="btn-tertiary" type="button" onClick={openAudioPicker}>
                            Replace audio
                          </button>
                        ) : null}
                      </>
                    ) : (
                      <button className="btn-tertiary" type="button" onClick={clearAudioFile}>
                        Remove audio file
                      </button>
                    )}
                  </div>
                ) : null}
              </div>

              <div className="submission-block submission-description-block">
                <div className="field-label-row field-label-row-stacked">
                  <label className="field-label" htmlFor="show-description">
                    Description
                  </label>
                  <span className="field-label-helper field-label-helper-body">
                    Briefly describe your show. The description will be used in Mixcloud and social media for the daily
                    schedule post. If you leave it blank we will have to improvise 😎
                  </span>
                  <span id="show-description-limit" className="field-label-helper">
                    {description.length}/{MIXCLOUD_DESCRIPTION_MAX_LENGTH} characters
                  </span>
                </div>
                <textarea
                  id="show-description"
                  className="textarea"
                  value={description}
                  placeholder="What the listenrs should expect from your show, or any other details you'd like to share."
                  onChange={(event) => setDescription(event.target.value)}
                  disabled={isEpisodeLocked}
                  maxLength={MIXCLOUD_DESCRIPTION_MAX_LENGTH}
                  aria-describedby="show-description-limit"
                  rows={4}
                />
              </div>
            </div>
          </div>

          <div className="submission-tags-row">
            <div className="field-label-row submission-tags-label-row">
              <label className="field-label" htmlFor="show-tags">
                Tags
              </label>
              <span className="field-label-helper">5 tags max. Start typing, select a tag and press Enter.</span>
            </div>
            <div className="tags-input-shell submission-tags-shell">
              <div className="tags-chip-row">
                {selectedTags.map((tag) => (
                  <span className="tag-chip" key={tag}>
                    {tag}
                    <button
                      type="button"
                      className="tag-chip-remove"
                      onClick={() => removeTag(tag)}
                      disabled={isEpisodeLocked}
                      aria-label={`Remove ${tag}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
                <input
                  id="show-tags"
                  ref={tagInputRef}
                  className="input tag-input"
                  type="text"
                  value={tagInputValue}
                  placeholder="Type a genre tag"
                  onFocus={() => setIsTagMenuOpen(true)}
                  onBlur={() => { window.setTimeout(() => setIsTagMenuOpen(false), 100); }}
                  onChange={(event) => { setTagInputValue(event.target.value); setIsTagMenuOpen(true); }}
                  onKeyDown={onTagInputKeyDown}
                  disabled={isEpisodeLocked}
                />
              </div>
              {isTagMenuOpen && (filteredTagSuggestions.length > 0 || normalizedTagInput) ? (
                <div className="tags-suggestions" role="listbox" aria-label="Genre suggestions">
                  {filteredTagSuggestions.map((tag, index) => (
                    <button
                      key={tag}
                      type="button"
                      className={`tag-suggestion-item ${index === highlightedTagIndex ? "tag-suggestion-item-active" : ""}`}
                      onMouseDown={(event) => { event.preventDefault(); addTag(tag); }}
                    >
                      {tag}
                    </button>
                  ))}
                  {normalizedTagInput && !MUSICBRAINZ_GENRE_TAGS.includes(normalizedTagInput) ? (
                    <button
                      type="button"
                      className="tag-suggestion-item tag-suggestion-create"
                      onMouseDown={(event) => { event.preventDefault(); addTag(normalizedTagInput); }}
                    >
                      Create &quot;{normalizedTagInput}&quot;
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className={`submission-submit-wrap${onCancelShow ? "" : " submission-submit-wrap-single"}`}>
            {DEV_MOCK_SUBMISSIONS_AVAILABLE ? (
              <label className="dev-mock-submission">
                <input
                  type="checkbox"
                  checked={isMockSubmissionEnabled}
                  onChange={(event) => setIsMockSubmissionEnabled(event.target.checked)}
                  disabled={isLoading || isEpisodeLocked}
                />
                Mock submission — no files or services will be changed
              </label>
            ) : null}
            {isSubmissionComplete && !isEpisodeLocked ? (
              <p className="message" role="status">
                This episode has artwork and audio. You can replace any content until it is published or archived.
              </p>
            ) : null}
            {isEpisodeLocked ? (
              <p className="message" role="status">
                This episode has been published or archived. All content is locked.
              </p>
            ) : null}
            {onCancelShow ? (
              <button
                className="show-cancel-trigger submission-cancel"
                type="button"
                onClick={onCancelShow}
                disabled={isLoading || isArtworkGenerating}
              >
                Cancel show
              </button>
            ) : null}
            <button
              className={submitAllSuccess ? "button-success-static submission-submit" : "button button-primary submission-submit"}
              type="button"
              onClick={() => onSubmit()}
              disabled={
                isLoading
                || isArtworkGenerating
                || isEpisodeLocked
                || (hasPersistedSubmission && !hasUnsavedChanges)
              }
            >
              {isEpisodeLocked
                ? "Episode locked"
                : isLoading
                ? hasPersistedSubmission ? "Saving changes..." : "Submitting show..."
                : submitAllSuccess
                  ? lastSubmitWasUpdate ? "Changes saved." : "Show submitted successfully."
                  : hasPersistedSubmission
                    ? isMockSubmissionActive ? "Mock save changes" : "Save changes"
                    : isMockSubmissionActive ? "Mock submit show" : "Submit show"}
            </button>
          </div>
        </>
      )}

      {errorMessage ? (
        <p className="message message-error">{errorMessage}</p>
      ) : null}
    </form>
  );
}
