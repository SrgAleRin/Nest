/**
 * Runs `run` over `items` with at most `limit` calls in flight and returns the
 * results in input order.
 */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const concurrency = Math.max(Math.floor(limit), 1);
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await run(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}
