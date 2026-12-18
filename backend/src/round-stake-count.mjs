// Do not coerce an absent count, a rounded integer, or a non-count into a real zero.
export function knownStakeCount(raw) {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^[0-9]+$/.test(raw))) return null;
  const count = Number(raw);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

// A chain amount is an integer string. Do not stringify a rounded JS number.
export function knownStakeRaw(raw) {
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return null;
  if (!['bigint', 'number', 'string'].includes(typeof raw)) return null;
  const value = String(raw);
  return /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < (1n << 128n) ? value : null;
}

export function knownRoundScore(count) {
  return Number.isInteger(count) && count >= 0 && count <= 12 ? count : null;
}
