// A9 operations — verify pinned v17.5 compiled artifacts before any deployment or preflight.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const REQUIRED_CONTRACTS = ['JettonMaster', 'JettonWallet', 'RoundController', 'StakeTicket'];
// Pinned values of the audited candidate (commit 8a9e16a). artifacts.sha256 is the source of
// truth; these constants make a silent overwrite of artifacts.sha256 visible to preflight.
export const PINNED_SHA256 = Object.freeze({
  'build/JettonMaster.json': 'e54a6976db341bc1780716b132e0745ad5ecaf609d0b1c47efefdb438fbe449d',
  'build/JettonWallet.json': '2af448269a7b638fe0a78fe1b3de3ce1f13b4f3e636ab962d00161a7f7dc374f',
  'build/RoundController.json': 'e91da0b13d027af34f991c85dd9d40201beea2bb111e9bd6ff0ccb0563b890a3',
  'build/StakeTicket.json': '53b91fd885d9d0534af85bb0d5bb702c3b3a1d151e1a98d745bcc771facf0613',
  'build/abi/JettonMaster.json': 'a4672984a5abfcfa2703c32e07152e28a459e5bc94ba85ef50766cc243579590',
  'build/abi/JettonWallet.json': '713481090b8ae7b5d3af3df10cfda3740f06a5ce876b166b0b649ae311f4440a',
  'build/abi/RoundController.json': '491a11487e398febd6c4eca0cd024d8158c6d7eb331497053d6edf0e0982faa6',
  'build/abi/StakeTicket.json': 'a412fb5eb6adee67ff0922199423da123f5d969fc40b4cb0af63e7a13af66b06',
});
export const PINNED_CODE_HASH = Object.freeze({
  JettonMaster: '1295F7CA239E4AE321CCC460C59B76A47886EA6C4634498FACC3FCECA301DE64',
  JettonWallet: '13B0A5E30D8C2CD3A21F1814F587614E95719E6478213D2A39C3CE95878ABDDA',
  RoundController: '64DF8BD5D023739DB055679DF7FBD951D7D8C68FAA7C4D131DAAF0ABD24E129F',
  StakeTicket: '512EE065D7533827A579224F6612902C9959379BB81C9420858DF94E1C7CB057',
});
export const PINNED_VERSION = Object.freeze({
  JettonMaster: '16.3.0', JettonWallet: '16.3.0', RoundController: '17.5.0', StakeTicket: '17.5.0',
});

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function parseArtifactsManifest(artifactsDir) {
  const text = await readFile(join(artifactsDir, 'artifacts.sha256'), 'utf8');
  const entries = new Map();
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/);
    if (m) entries.set(m[2], m[1]);
  }
  return entries;
}

/**
 * Verify the v17.5 artifact tree. Never trusts only artifacts.sha256: also checks the pinned
 * constants so a swapped manifest is detected. Returns { ok, errors, contracts }.
 */
export async function verifyArtifacts(artifactsDir, { pinned = true } = {}) {
  const dir = resolve(artifactsDir);
  const errors = [];
  const contracts = {};
  let entries;
  try {
    entries = await parseArtifactsManifest(dir);
  } catch (error) {
    return { ok: false, errors: [`cannot read artifacts.sha256: ${error.message}`], contracts };
  }
  for (const name of REQUIRED_CONTRACTS) {
    for (const suffix of ['.json']) {
      for (const rel of [`build/${name}${suffix}`, `build/abi/${name}${suffix}`]) {
        const listed = entries.get(rel);
        if (!listed) { errors.push(`artifacts.sha256 missing entry ${rel}`); continue; }
        let bytes;
        try { bytes = await readFile(join(dir, rel)); } catch { errors.push(`missing artifact ${rel}`); continue; }
        const actual = sha256Hex(bytes);
        if (actual !== listed) errors.push(`artifact hash mismatch ${rel}: ${actual} != listed ${listed}`);
        if (pinned) {
          const expected = PINNED_SHA256[rel];
          if (!expected) errors.push(`no pinned hash for ${rel}`);
          else if (actual !== expected) errors.push(`artifact ${rel} differs from pinned audit hash ${expected}`);
        }
        if (rel === `build/${name}.json`) {
          const code = JSON.parse(bytes.toString('utf8'));
          if (!/^[0-9A-F]{64}$/.test(code.hash || '')) errors.push(`${name} code hash malformed`);
          if (pinned && code.hash !== PINNED_CODE_HASH[name]) errors.push(`${name} code hash differs from pinned audit hash`);
          if (!code.code_boc64 || Buffer.from(code.code_boc64, 'base64').length === 0) errors.push(`${name} code_boc64 missing`);
          contracts[name] = { ...contracts[name], codeHash: code.hash, codeBocBytes: Buffer.from(code.code_boc64, 'base64').length };
        }
        if (rel === `build/abi/${name}.json`) {
          const abi = JSON.parse(bytes.toString('utf8'));
          if (pinned && abi.version !== PINNED_VERSION[name]) errors.push(`${name} ABI version ${abi.version} != ${PINNED_VERSION[name]}`);
          if (abi.contract_name !== name) errors.push(`${name} ABI contract_name mismatch`);
          contracts[name] = { ...contracts[name], version: abi.version, getters: (abi.get_methods || []).map(m => m.name) };
        }
      }
    }
  }
  for (const rel of entries.keys()) {
    if (pinned && !PINNED_SHA256[rel]) errors.push(`unexpected artifact entry ${rel}`);
  }
  return { ok: errors.length === 0, errors, contracts };
}
