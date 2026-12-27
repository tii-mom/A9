// Stable equivalent of filter → sort → slice(0, limit) for in-memory stores.
// Keep at most two pages of candidates. On ties, an earlier record wins.
// A negative end means "all but the last N", so it needs the full result.
export function rankedPage(records, limit, compare, include) {
  const end = Math.trunc(+limit);
  if (!end) return [];
  const rows = [];
  let cutoff;
  for (const row of records) {
    if (!include(row) || (cutoff && compare(row, cutoff) >= 0)) continue;
    rows.push(row);
    if (rows.length === 2 * end) {
      rows.sort(compare);
      rows.length = end;
      cutoff = rows[end - 1];
    }
  }
  return rows.sort(compare).slice(0, end);
}
