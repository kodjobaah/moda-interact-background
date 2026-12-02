/** Observe the operation as soon as it starts, so an early rejection cannot
 * leave a test waiting on a barrier it will never reach. Bound the wait even
 * if a dependency hangs. Callers must release held gates in finally. */
export async function waitForRaceBarrier(
  reached: Promise<void>,
  label: string,
  ...operations: Promise<unknown>[]
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reached,
      ...operations.map((operation) =>
        operation.then(() => {
          throw new Error(`Operation completed before race barrier: ${label}`);
        }),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for race barrier: ${label}`));
        }, 10_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
