function normalizeTitlePart(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("en");
}

function calendarTitleParts(value) {
  const title = String(value || "").trim();
  const separator = /\s+[-–—]\s+/.exec(title);
  if (!separator) return null;

  const producerName = title.slice(0, separator.index).trim();
  const radioShow = title.slice(separator.index + separator[0].length).trim();
  return producerName && radioShow ? { producerName, radioShow } : null;
}

export function artworkRadioShowFromCalendarTitle(producerName, canonicalRadioShow, calendarTitle) {
  const canonicalShow = String(canonicalRadioShow || "").trim();
  const occurrenceTitle = String(calendarTitle || "").trim();
  if (!occurrenceTitle) return canonicalShow;

  const canonicalTitle = `${String(producerName || "").trim()} - ${canonicalShow}`;
  const normalizedCanonical = normalizeTitlePart(canonicalTitle).replace(/\s+[-–—]\s+/g, " - ");
  const normalizedOccurrence = normalizeTitlePart(occurrenceTitle).replace(/\s+[-–—]\s+/g, " - ");
  if (normalizedOccurrence === normalizedCanonical) return canonicalShow;

  const occurrenceParts = calendarTitleParts(occurrenceTitle);
  if (
    occurrenceParts
    && normalizeTitlePart(occurrenceParts.producerName) === normalizeTitlePart(producerName)
  ) {
    return occurrenceParts.radioShow;
  }

  return occurrenceTitle;
}
