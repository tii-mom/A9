// D-10 operations adapter: read card A9 liability evidence from SQLite (read-only).
// Pure computation lives in backend/src/card-liability.mjs so the Worker
// dashboard and the CLI share one definition.
import { hasTable } from './db.mjs';
import { CARD_COLUMNS, CARD_QUERIES, summarizeCardLiability, formatCardLiabilityReport } from '../../backend/src/card-liability.mjs';

export const CARD_LIABILITY_TABLES = Object.keys(CARD_COLUMNS);

function missingSchema(db) {
  const missing = [];
  for (const table of CARD_LIABILITY_TABLES) {
    if (!hasTable(db, table)) { missing.push(table); continue; }
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name));
    for (const col of CARD_COLUMNS[table]) {
      if (!cols.has(col)) missing.push(`${table}.${col}`);
    }
  }
  return missing;
}

/**
 * Build the card A9 liability report from a SQLite database opened read-only.
 * Missing table/column -> status UNKNOWN (fail-closed), never a healthy zero.
 */
export function readCardLiability(db, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const missing = missingSchema(db);
  if (missing.length) {
    return summarizeCardLiability({ tablesMissing: missing, tablesAvailable: false, nowSec });
  }
  // Only listings need two passes. Stream the already ordered event history
  // and the single-pass intent tables without retaining their entire payloads.
  const [listings, paidIntents, orderedEvents, stakeIntents] = CARD_QUERIES.map((sql, i) => {
    const stmt = db.prepare(sql);
    return i && stmt.iterate ? stmt.iterate() : stmt.all();
  });
  const report = summarizeCardLiability({ listings, paidIntents, orderedEvents, stakeIntents, nowSec });
  if (!report.anomalies.some(a => a.code === 'CARD_EVENT_TIME_INVALID')) return report;

  // Mixed SQLite types can sort differently from Number(created_at). Keep the
  // same diagnostic IDs and amounts as the Worker even for an invalid history.
  const [rows, paid, events, stakes] = CARD_QUERIES.map(sql => db.prepare(sql).all());
  const diagnostic = summarizeCardLiability({ listings: rows, paidIntents: paid, events, stakeIntents: stakes, nowSec });
  return diagnostic.status === 'UNKNOWN' ? diagnostic : report;
}

export function formatCardLiability(report) { return formatCardLiabilityReport(report); }

export { summarizeCardLiability, formatCardLiabilityReport };
