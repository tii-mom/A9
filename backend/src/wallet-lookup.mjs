// Compare legacy address columns only. Session, network, signed evidence,
// transaction hashes and canonical wallet_key columns keep exact equality.
import { addressAliases, addressKey, normalizeTonAddress } from './ton-address.mjs';

// SQLite has no TON decoder. Generate validated targets in JS and seek a
// bounded set of prefixes in the existing binary indexes. Only raw hex is
// case-insensitive. Base64 keeps its case, including the checksum bytes.
export function walletRanges(input) {
  const key = normalizeTonAddress(input);
  if (!key) return [[addressKey(input), 0, [addressKey(input)]]];
  return addressAliases(key).map((value, i) => {
    const start = i ? '' : key.slice(0, key.indexOf(':') + 1);
    let prefixes = [start];
    for (const ch of value.slice(start.length, i ? 6 : start.length + 4)) {
      const other = i ? (ch === '-' ? '+' : ch === '_' ? '/' : ch) : ch.toUpperCase();
      prefixes = ch === other ? prefixes.map(p => p + ch)
        : prefixes.flatMap(p => [p + ch, p + other]);
      if (prefixes.length >= 8) break;
    }
    return [value, i ? 2 : 1, prefixes];
  });
}

export function walletLookup(...values) {
  return JSON.stringify([...new Set(values.filter(Boolean).map(addressKey))].flatMap(walletRanges));
}

// All table/column expressions below come from fixed source code, never
// request data. A single bound JSON value covers any number of spellings.
export function matchRange(column, range, prefix) {
  return `${column} >= ${prefix} AND ${column} < ${prefix} || char(127)
    AND CASE json_extract(${range}, '$[1]')
      WHEN 1 THEN lower(${column})
      WHEN 2 THEN replace(replace(${column}, '+', '-'), '/', '_')
      ELSE ${column} END = json_extract(${range}, '$[0]')`;
}

export function storedWallets(table, column, where = '') {
  return `SELECT legacy.${column} FROM json_each(?) form
    CROSS JOIN json_each(form.value, '$[2]') prefix
    CROSS JOIN ${table} legacy
    WHERE ${where} ${matchRange('legacy.' + column, 'form.value', 'prefix.value')}`;
}

// For small subsets already selected by a stronger key (order, campaign,
// round, etc.), avoid an extra table lookup.
export function matchesWallet(column) {
  return `(CASE
      WHEN ((length(${column}) = 66 AND substr(${column},1,2) = '0:')
         OR (length(${column}) = 67 AND substr(${column},1,3) = '-1:'))
         AND substr(${column},-64) NOT GLOB '*[^0-9a-fA-F]*' THEN lower(${column})
      WHEN length(${column}) = 48 THEN replace(replace(${column}, '+', '-'), '/', '_')
      ELSE ${column} END
    IN (SELECT value FROM json_each(?)))`;
}

export function walletForms(...values) {
  return JSON.stringify([...new Set(values.filter(Boolean).flatMap(v => addressAliases(addressKey(v))))]);
}
