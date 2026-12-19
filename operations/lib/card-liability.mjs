// D-10 operations adapter: read card A9 liability evidence from SQLite (read-only).
// Pure computation lives in backend/src/card-liability.mjs so the Worker
// dashboard and the CLI share one definition.
import { hasTable } from './db.mjs';
import { summarizeCardLiability, formatCardLiabilityReport } from '../../backend/src/card-liability.mjs';

export const CARD_LIABILITY_TABLES = [
  'quest_card_listings', 'quest_card_paid_intents', 'quest_card_events', 'quest_card_stake_intents',
];

const REQUIRED_COLUMNS = {
  quest_card_listings: ['listing_id', 'card_id', 'seller_wallet_address', 'team_fee_wallet_address', 'buyer_wallet_address',
    'status', 'reconcile_status', 'payment_submitted', 'seller_net_a9_raw', 'team_fee_a9_raw', 'tier'],
  quest_card_paid_intents: ['intent_id', 'kind', 'tier', 'amount_raw', 'recipient', 'wallet_address',
    'created_at', 'expires_at', 'cancelled_at', 'output_card_id'],
  quest_card_events: ['event_id', 'card_id', 'event_type', 'detail_json', 'created_at'],
  quest_card_stake_intents: ['intent_id', 'status', 'signing_prepared_at', 'round_id', 'wallet_address',
    'card_count', 'highest_tier', 'total_face_raw', 'stake_tx_hash', 'card_verified'],
};

function missingSchema(db) {
  const missing = [];
  for (const table of CARD_LIABILITY_TABLES) {
    if (!hasTable(db, table)) { missing.push(table); continue; }
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name));
    for (const col of REQUIRED_COLUMNS[table]) {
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
  const listings = db.prepare('SELECT * FROM quest_card_listings').all();
  const paidIntents = db.prepare('SELECT * FROM quest_card_paid_intents').all();
  const events = db.prepare('SELECT * FROM quest_card_events ORDER BY created_at, event_id').all();
  const stakeIntents = db.prepare('SELECT * FROM quest_card_stake_intents').all();
  return summarizeCardLiability({ listings, paidIntents, events, stakeIntents, nowSec });
}

export function formatCardLiability(report) { return formatCardLiabilityReport(report); }

export { summarizeCardLiability, formatCardLiabilityReport };
