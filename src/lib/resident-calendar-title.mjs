function normalizeTitle(value) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

export function renamedResidentEventTitle(title, currentResidentName, nextResidentName) {
  const trimmedTitle = title.trim();
  const separator = /\s+[-–—]\s+/.exec(trimmedTitle);
  if (!separator) {
    return normalizeTitle(trimmedTitle) === normalizeTitle(currentResidentName)
      ? nextResidentName
      : `${nextResidentName} - ${trimmedTitle}`;
  }
  const showName = trimmedTitle.slice(separator.index + separator[0].length).trim();
  return showName ? `${nextResidentName} - ${showName}` : nextResidentName;
}

export function calendarRenameTargetIds(events) {
  return [...new Set(events.flatMap((event) => {
    const targetId = event.recurringEventId || event.id;
    return targetId ? [targetId] : [];
  }))];
}
