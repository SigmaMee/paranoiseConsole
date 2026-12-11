export function buildPartialFailureMessage(results) {
  const failures = results
    .filter(({ result }) => result?.success === false)
    .map(({ label, result }) => `${label}: ${result.message || "Operation failed."}`);

  return ["Submission completed with partial failure.", ...failures].join(" ");
}
