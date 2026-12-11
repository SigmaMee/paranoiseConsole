export function isAlreadyMissingCentovaTrack(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.toLowerCase().includes("no matching tracks found");
}
