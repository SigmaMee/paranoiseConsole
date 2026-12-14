export function isRecoverableMultipartTransportError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const normalizedMessage = message.toLowerCase();

  return normalizedMessage.includes("timed out")
    || normalizedMessage.includes("timeout")
    || normalizedMessage.includes("network error");
}
