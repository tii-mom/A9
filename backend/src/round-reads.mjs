// 限制 TonCenter 并发批读上限（默认 3），并确保已启动的读取全部结束后再判定失败。
export async function readRoundsInBatchesSettled(
  roundIds,
  readRound,
  { beforeBatch = null, batchSize = 3, isFatalError = null } = {},
) {
  const step = Math.max(1, Number(batchSize) || 3);
  const results = [];
  const items = [];
  const errors = [];
  for (let offset = 0; offset < roundIds.length; offset += step) {
    if (beforeBatch) await beforeBatch();
    const batch = roundIds.slice(offset, offset + step);
    const settled = await Promise.allSettled(
      batch.map((roundId) => Promise.resolve().then(() => readRound(roundId))),
    );
    let fatalError = null;
    for (let index = 0; index < settled.length; index += 1) {
      const roundId = batch[index];
      const outcome = settled[index];
      if (outcome.status === 'fulfilled') {
        results.push({ roundId, status: 'fulfilled', value: outcome.value });
        items.push(outcome.value);
      } else {
        results.push({ roundId, status: 'rejected', reason: outcome.reason });
        errors.push({ roundId, reason: outcome.reason });
        if (!fatalError && typeof isFatalError === 'function' && isFatalError(outcome.reason)) {
          fatalError = outcome.reason;
        }
      }
    }
    if (fatalError) throw fatalError;
  }
  return { items, results, errors };
}

export async function readRoundsInBatches(roundIds, readRound, { beforeBatch = null, batchSize = 3 } = {}) {
  const step = Math.max(1, Number(batchSize) || 3);
  const results = [];
  for (let offset = 0; offset < roundIds.length; offset += step) {
    if (beforeBatch) await beforeBatch();
    const batch = roundIds.slice(offset, offset + step);
    const settled = await Promise.allSettled(batch.map((roundId) => Promise.resolve().then(() => readRound(roundId))));
    const failed = settled.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    results.push(...settled.map((result) => result.value));
  }
  return results;
}
