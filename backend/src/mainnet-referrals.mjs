// Review and commit must read exactly the same attribution rows in the card DB.
// A group with no invitations also needs a guard against a concurrent first bind.
import { addressAliases, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { V17RewardError } from './v17-rewards.mjs';

const GROUP_SIZE = 64;
// Reject malformed Unix seconds during reconciliation, even if a millisecond
// value would otherwise look like an irrelevant late binding.
const snapshotSql = `SELECT json_group_array(json_array(
    wallet, subject_key, referrer_id, bound_at, code_wallet, code_address, code_network,
    code_created, legacy_wallet, legacy_address, pending_key
  )) AS evidence FROM (
    SELECT json_extract(a.value,'$[0]') wallet, r.subject_key, r.referrer_id, r.bound_at,
      c.wallet_key code_wallet, c.wallet_address code_address, c.network code_network, c.created_at code_created,
      b.wallet_key legacy_wallet, b.wallet_address legacy_address, b.pending_wallet_key pending_key
    FROM json_each(?) a
    CROSS JOIN referrals r ON r.subject_key=json_extract(a.value,'$[1]')
    LEFT JOIN referral_short_codes c ON c.code=upper(trim(r.referrer_id))
    LEFT JOIN wallet_bindings b ON b.tg_user_id=trim(r.referrer_id)
    WHERE typeof(r.bound_at) != 'integer' OR r.bound_at > 4294967295
       OR r.bound_at <= json_extract(a.value,'$[2]')
    ORDER BY wallet, r.bound_at, r.subject_key
  )`;

function reconcile() {
  throw new V17RewardError('REFERRER_UNRESOLVED', 'Referrer requires reconciliation');
}

function aliasesFor(key, through = 0xffffffff) {
  if (!Number.isSafeInteger(through) || through <= 0 || through > 0xffffffff) reconcile();
  const forms = new Set([key.toUpperCase()]);
  for (const value of addressAliases(key)) {
    forms.add(value);
    if (value !== key) forms.add(value.replaceAll('-', '+').replaceAll('_', '/'));
  }
  return [...forms].map(alias => [key, alias, through]);
}

function recipientFor(entry, chainId) {
  const [key, subject, raw, boundAt, codeKey, codeAddress, network, created, legacyKey, legacyAddress, pending] = entry;
  const wrongNetwork = address => chainId === '-239' && parseTonAddress(address)?.testOnly;
  const ref = String(raw || '').trim();
  if (!ref || !Number.isSafeInteger(boundAt) || boundAt <= 0 || boundAt > 0xffffffff || normalizeTonAddress(subject) !== key) reconcile();
  // A numeric six-character code can collide with a historical Telegram ID.
  // Never let a later code, a different network or a pending rebind redirect a reward.
  const numeric = /^[1-9]\d{0,19}$/.test(ref);
  if (numeric && (pending || (legacyKey && (normalizeTonAddress(legacyAddress) !== legacyKey ||
      wrongNetwork(legacyAddress))))) reconcile();
  if (codeKey !== null) {
    if (network !== chainId || !/^[a-z0-9]{6}$/i.test(ref) ||
        !Number.isSafeInteger(created) || created <= 0 || created > boundAt ||
        !codeKey || normalizeTonAddress(codeAddress) !== codeKey || wrongNetwork(codeAddress) ||
        (numeric && legacyKey && legacyKey !== codeKey)) reconcile();
    return codeKey;
  }
  const wallet = numeric ? legacyKey : normalizeTonAddress(ref);
  if (!wallet || wrongNetwork(ref)) reconcile();
  return wallet;
}

async function readBindings(db, eligible, chainId) {
  const referrals = new Map(), evidence = [], guards = [];
  for (let i = 0; i < eligible.length; i += GROUP_SIZE) {
    const aliases = JSON.stringify(eligible.slice(i, i + GROUP_SIZE).flatMap(p =>
      aliasesFor(p.walletKey, p.through)));
    const row = await db.prepare(snapshotSql).bind(aliases).first();
    if (typeof row?.evidence !== 'string') reconcile();
    if (chainId === '-239') {
      evidence.push(row.evidence);
      guards.push({predicate:'(' + snapshotSql + ')=?', args:[aliases, row.evidence]});
    }
    for (const entry of JSON.parse(row.evidence)) {
      const [key,,,boundAt] = entry;
      const wallet = recipientFor(entry, chainId);
      const previous = referrals.get(key);
      if (previous && previous.wallet !== wallet) reconcile();
      if (!previous) referrals.set(key, { wallet, boundAt });
    }
  }
  return { referrals, evidence, guards };
}

export function readMainnetReferrals(db, eligible) {
  return readBindings(db, eligible, '-239');
}

export async function readTestnetReferrals(db, eligible) {
  const { referrals } = await readBindings(db, eligible, '-3');
  return referrals;
}
