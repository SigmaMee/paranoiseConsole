export async function retryWithBackoff(operation, options = {}) {
  const delays = options.delays ?? [0, 2_000, 5_000, 10_000, 20_000];
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let lastResult;

  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    const delay = delays[attempt];
    if (delay > 0) await sleep(delay);

    lastResult = await operation(attempt + 1);
    if (lastResult.success) return lastResult;
  }

  return lastResult;
}
