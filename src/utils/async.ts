export type SingleFlightResult<T> = { started: true; value: T } | { started: false };

/** Start work only after the call, and abort its signal on timeout. If a task
 * ignores cancellation, keep awaiting its settlement so keyed flights cannot
 * restart the same logical work while the old task is still alive. */
export async function withTimeout<T>(
  task: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  const taskPromise = Promise.resolve().then(() => task(controller.signal));
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timeoutError = new Error(`${label} timed out after ${Math.round(ms / 1000)}s`);
      controller.abort(timeoutError);
      reject(timeoutError);
    }, ms);
  });
  try {
    return await Promise.race([taskPromise, timeout]);
  } catch (err) {
    if (timeoutError && err === timeoutError) {
      await taskPromise.catch(() => {});
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class KeyedSingleFlight {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<SingleFlightResult<T>> {
    if (this.inFlight.has(key)) return { started: false };
    const promise = Promise.resolve().then(task);
    this.inFlight.set(key, promise);
    try {
      return { started: true, value: await promise };
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }
}
