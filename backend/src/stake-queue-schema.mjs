// Track the actual partial indexes, independently of the migration ledger.
export const stakeQueueIndexes = [
  ['idx_quest_card_stake_reconcile', 'PENDING', '0022'],
  ['idx_stake_queue_review', 'REVIEW', '0046'],
];
export function matchesStakeIndex(row, name, status) {
  if (row?.tbl_name !== 'quest_card_stake_intents') return false;
  const ddl = String(row.sql || '').trim().replace(/\s+/g, ' ')
    .replace(/^CREATE INDEX IF NOT EXISTS /, 'CREATE INDEX ').replace(/;$/, '');
  return ddl === `CREATE INDEX ${name} ON quest_card_stake_intents(updated_at, intent_id) WHERE status = '${status}' AND signing_prepared_at IS NOT NULL`;
}
