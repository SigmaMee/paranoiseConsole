function slugifyFilenamePart(value, fallback) {
  const slug = String(value || "")
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/æ/gi, "ae")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug || fallback;
}

function showNameFromCalendarTitle(calendarTitle) {
  const title = String(calendarTitle || "").trim();
  const match = title.match(/^.+?\s+[-–—]\s+(.+)$/);
  return match?.[1]?.trim() || title;
}

export function canonicalAudioFilename(residentSlug, calendarTitle, airingDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(airingDate)) {
    throw new Error("A valid airing date is required for the audio filename.");
  }

  const resident = slugifyFilenamePart(residentSlug, "resident");
  const show = slugifyFilenamePart(showNameFromCalendarTitle(calendarTitle), "show");
  const suffix = `-${airingDate}.mp3`;
  const residentPart = resident.slice(0, 80);
  const showPart = show.slice(0, 180 - residentPart.length - suffix.length - 1);
  return `${residentPart}-${showPart || "show"}${suffix}`;
}
