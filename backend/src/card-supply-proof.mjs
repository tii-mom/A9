// Canonical JSON uses sorted object keys and preserves array order.
export function canonicalJson(value) {
  return JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

export async function sha256(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const holdingFields = Object.freeze(['t1Bound', 't1', 't2', 't3', 't4', 't5']);

export async function holdingsMerkleRoot(batchId, holdings) {
  if (!Array.isArray(holdings)) throw new Error('holdings must be an array');
  const sorted = [...holdings].sort((a, b) => a.walletKey < b.walletKey ? -1 : a.walletKey > b.walletKey ? 1 : 0);
  let level = [];
  for (const [i, row] of sorted.entries()) {
    if (typeof row.walletKey !== 'string' || !row.walletKey.trim() || row.walletKey === sorted[i - 1]?.walletKey) {
      throw new Error('distinct wallet keys required');
    }
    const counts = holdingFields.map(field => row[field]);
    if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('invalid holding count');
    level.push(await sha256(['A9_CARD_LEAF_V1', batchId, row.walletKey, ...counts].join(':')));
  }
  // Duplicate the last node on odd levels. Hash the concatenated raw digest bytes.
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const hex = level[i] + (level[i + 1] ?? level[i]);
      next.push(await sha256(Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16))));
    }
    level = next;
  }
  return level[0] ?? '0'.repeat(64);
}
