// Offline only. Preserve the exact 0006 bytes when extending the candidate.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { REALM_HASH, DIRECT_REALM_MIGRATION, DIRECT_REALM_HASH, DIRECT_HASH, DIRECT_BLIND_MIGRATION, DIRECT_BLIND_HASH,
  SINGULARITY_HASH, SINGULARITY_MIGRATION, VAULT_HASH, DIRECT_VAULT_MIGRATION, DIRECT_VAULT_HASH } from '../../src/v175/database.mjs';
import { vaultOrderGuard } from '../../src/vault-order-guard.mjs';

function source(file, hash) {
  const sql = readFileSync(new URL(file, import.meta.url), 'utf8');
  if (createHash('sha256').update(sql).digest('hex') !== hash) throw Error('DIRECT_SOURCE_DRIFT');
  return sql;
}
export function directScripts() {
  const original = source('direct-wallet-v1.sql', DIRECT_HASH);
  const blind = source(DIRECT_BLIND_MIGRATION, DIRECT_BLIND_HASH);
  const vault = source('../../migrations/0051_presale_box_vault.sql', VAULT_HASH);
  const guard = source(DIRECT_VAULT_MIGRATION, DIRECT_VAULT_HASH);
  const legacy = "o.status='COMPLETED' AND o.last_error IS NULL";
  const expected = blind.slice(blind.indexOf('DROP TRIGGER direct_wallet_guard;')).replace(legacy,
    "("+vaultOrderGuard(true)+")\n   OR json_type(o.checkout_quote_json,'$.quantity') IS NULL\n   AND "+legacy);
  if (guard.slice(guard.indexOf('DROP TRIGGER direct_wallet_guard;')) !== expected)
    throw Error('DIRECT_VAULT_GUARD_DRIFT');
  const prism = source(SINGULARITY_MIGRATION, SINGULARITY_HASH);
  const realm = source('../../migrations/0052_presale_box_reward_id.sql', REALM_HASH);
  const expanded = source(DIRECT_REALM_MIGRATION, DIRECT_REALM_HASH);
  return { original, blind, vault, guard, prism, realm, expanded, combined: [original, blind, vault, guard, prism, realm, expanded].join('\n-- statement\n') };
}
