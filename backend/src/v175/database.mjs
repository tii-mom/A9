import {readD1Catalog, catalogDigest, checkStandaloneSeeds} from './d1-catalog.mjs';
import {checkBusiness} from './business.mjs';
import {P3} from './p3-pins.mjs';
import {checkJointSnapshot} from './p3-readiness.mjs';
export {isD1Metadata, checkStandaloneSeeds} from './d1-catalog.mjs';

// New standalone D1 starts from the frozen 0001 baseline and applies only the reviewed
// incremental release migrations in order. Never invent the legacy 0001–0046 history.
export const BASELINE_MIGRATION = '0001_a9_v175_bootstrap.sql';
export const STANDALONE_RELEASE_MIGRATIONS = Object.freeze([
  BASELINE_MIGRATION,
  '0002_presale_inbound_to_address.sql',
  '0003_auth_session_tg_user_id.sql',
  '0004_presale_gram_and_card_a9_reserves.sql',
]);
// The draft is intentionally outside Wrangler's release directory.
export const ORACLE_MIGRATION = '0005_v175_round_oracle.sql';
export const RELEASE_HASHES = Object.freeze([
  'b66a2d70f6beaccc4f5bb64a556c67c698bcb1ef384f05615fa49fdac705a586',
  '025dd2e5971bfa62f73492686fdcd2924618365ffd9ca55b2491d75a09401a07',
  '4588f14776211fb1841a920f51e9f2d1f69371dd94cc5bd162aaa2971f2b4dcc',
  '96fe644f625c4e8347ee8a26e107862d24914c2f28a50a8c5a4f610c050f2257',
  '58f6b12370878da9c998e86f4c40362d6652d86d2c75351a7259385b06bff865',
]);
// Candidate only, never append to the Wrangler release list.
export const DIRECT_MIGRATION='0006_direct_v3.sql';
export const DIRECT_HASH='40039bbd548ca4fc3dda00f04a4e5a56f08fe07414f3e9ea956c1dd5e71087d4';
const directFingerprints=new Map([
  [4,'56be04ef0825b3952405394f9da8fa9815229c1a18cdf75c590233011c562f0d'],
  [5,'358b1cd78cab0a0298fb3c307d576b25a0123a23f95442c97a1372f59b87a7de'],
]);
// An old, verified 0006 can still settle accepted orders. New Direct
// checkouts require the extended guard. Neither draft is a release.
export const DIRECT_BLIND_MIGRATION='0007_direct_blind_box.sql';
export const DIRECT_BLIND_HASH='e0c90fa3e7fba7a3be06202c18551ef97ccb7484cbaebdba35ca04355f54d7ba';
const blindFingerprints=new Map([
  [4,'31c59fb277d73f4ebef5008966070b0ad1411f238a725f91ae11c1a82d7d8bbf'],
  [5,'469138d9d41053b3df6d47b204565b38d6ae0e78ee6b1c665e1ca47d30c14de3'],
]);
// Offline vault candidates. The standard and standalone ledgers use the
// same vault SQL bytes. Direct adds a guard after the shared tables exist.
export const VAULT_MIGRATION='0008_presale_box_vault.sql';
export const VAULT_HASH='49bf5d66a08824aeb046d0cb8c5693fb53b764e094d452fff88fe4fc95f2ce64';
export const DIRECT_VAULT_MIGRATION='0009_direct_box_vault.sql';
export const DIRECT_VAULT_HASH='0edbb2d08c05e7fa3a32f377f6f8fe9f6c5d5e0a3f3a4c50ca9ae8668d8fd904';
export const SINGULARITY_MIGRATION='0010_direct_singularity.sql';
export const SINGULARITY_HASH='ca1828317fd2379e503adadc403e4d2efc5137e9e4134fe446d49d3f3010ef39';
export const REALM_MIGRATION='0011_presale_box_reward_id.sql';
export const REALM_HASH='babd8fb110ab0e37fce2cafd4a371f23e150d1e7bd5fb8a9d1b6c3d25ba7a1eb';
export const DIRECT_REALM_MIGRATION='0012_direct_realms.sql';
export const DIRECT_REALM_HASH='ea7271b92ddda2325ac46d3005d7eb56b3a8f46471583549b97e7a5cf426ac65';
const prismDirect=new Map([[4,'497e75b53acc6438101a683aace4fc9119b4e0018f0c5f7ff47c4c00988148cf'],[5,'145159502f2be52418a0cc391be6ec6af332a44f253a5b093c0b7d7aa769c407']]);
const prismVault=new Map([[4,'1b681d1ee071f9f45964df9cb794101ca443ba1ad84b589e6efceb689652f4e2'],[5,'71ff6aa379bb0cd30393e615642d98519cd1fd302169f834009839f081e2012e']]);
const vaultFingerprints=new Map([
  [4,'ffdacf4e0202932a753be92654e9f5d1e9acabf6e9198a270fa797e00ee94679'],
  [5,'efc7c0edea955e1472f1469ff633d9afff9d3d2c25d36cb60548c1b3b27a9710'],
]);
const directVaultFingerprints=new Map([
  [4,'2ed9320a0f500c3e9e71698f9b83b7859ee6b87b11bdcb95ac821c77675d9c01'],
  [5,'665869b6c331f634179fae5f0d0c717263c7321f16a0cd4460c6162d5b4ec11f'],
]);
const vaultFirstFingerprints=new Map([
  [4,'4f9e22e0eaa81a1e95fa5da64d715d1432203316e08bb42266296e9fb26e824b'],
  [5,'5f6075a3c3523ffa4d606006f4333818e9e65a775088211fae5555fc9c0e80a7'],
]);
const names = [...STANDALONE_RELEASE_MIGRATIONS, ORACLE_MIGRATION];
const fingerprints = new Map([
  [4, '96693b4ec91efde4fe3593813b2ae7ff7be428214ab3afca405fc5ff033baa9b'],
  [5, '8f28b1c19f8e3eb826f9590adb7a70099694a897d6ddbce7cf0e139b8f1fb4c8'],
]);
const candidatePaths = [
  [[VAULT_MIGRATION, REALM_MIGRATION],
    new Map([[4,'5c0267b6a0d1449966c3e3e0b6fe8f739bb988386c9a8a6b654f105bbe44ec2d'],[5,'f3856012afcc3b035353189dc5cf5ce4d2da22192e0654f9f403e9e18fc08e03']])],
  [[DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, VAULT_MIGRATION, DIRECT_VAULT_MIGRATION, SINGULARITY_MIGRATION, REALM_MIGRATION, DIRECT_REALM_MIGRATION],
    new Map([[4,'f2ee41e2156ee1ed27c03869caec2ea909ae1c6292e1a554f17c4b9a88dac20e'],[5,'aa5f626cbf939afee22fc54b80cd296f95eb34ad1e8a0431b6702e247061457d']])],
  [[VAULT_MIGRATION, DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, DIRECT_VAULT_MIGRATION, SINGULARITY_MIGRATION, REALM_MIGRATION, DIRECT_REALM_MIGRATION],
    new Map([[4,'60eb4577df783bfd97a40370702fa97da612043e1e34a698895fde644917d23f'],[5,'35f2bc90963839c15a23c253a4df69e7c6edb2fb975f2d663a3a998fe8b9a7e8']])],
  [[VAULT_MIGRATION, REALM_MIGRATION, DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, DIRECT_VAULT_MIGRATION, SINGULARITY_MIGRATION, DIRECT_REALM_MIGRATION],
    new Map([[4,'11bdfeb6277ac09cdb64907d5c73c4d37e272500761977677bac2f29d3dd7b2c'],[5,'849425c1c6bed5e1272d9210372c99836d512460964e536dee9dbcd9222c7fbc']])],
  [[], fingerprints],
  [[DIRECT_MIGRATION], directFingerprints],
  [[DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION], blindFingerprints],
  [[VAULT_MIGRATION], vaultFingerprints],
  [[DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, VAULT_MIGRATION, DIRECT_VAULT_MIGRATION], directVaultFingerprints],
  [[VAULT_MIGRATION, DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, DIRECT_VAULT_MIGRATION], vaultFirstFingerprints],
  [[DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, VAULT_MIGRATION, DIRECT_VAULT_MIGRATION, SINGULARITY_MIGRATION], prismDirect],
  [[VAULT_MIGRATION, DIRECT_MIGRATION, DIRECT_BLIND_MIGRATION, DIRECT_VAULT_MIGRATION, SINGULARITY_MIGRATION], prismVault],
];
const candidateHashes = new Map([
  [REALM_MIGRATION, REALM_HASH], [DIRECT_REALM_MIGRATION, DIRECT_REALM_HASH],
  [DIRECT_MIGRATION, DIRECT_HASH], [DIRECT_BLIND_MIGRATION, DIRECT_BLIND_HASH],
  [VAULT_MIGRATION, VAULT_HASH], [DIRECT_VAULT_MIGRATION, DIRECT_VAULT_HASH], [SINGULARITY_MIGRATION, SINGULARITY_HASH],
]);

// The reviewed vault indexes are an atomic, reversible adjunct to the
// existing release. Pin the ENTIRE resulting catalog for each supported
// history. Do not omit any user indexes or loosen the migration checks.
const vaultCatalogs = new Map([
  // Full catalogs after 0010, 0011 or 0012, with all three R4 indexes.
  ['497e75b53acc6438101a683aace4fc9119b4e0018f0c5f7ff47c4c00988148cf', 'cf091828c5d7ea2c86312d50ddd49e33cef82ef64317cbbb5b1fd3e8901b3359'],
  ['1b681d1ee071f9f45964df9cb794101ca443ba1ad84b589e6efceb689652f4e2', 'e58af2f4af94358c52f6f1fbc2b4a2be72fda4d1bb414943053bb85172253c1b'],
  ['5c0267b6a0d1449966c3e3e0b6fe8f739bb988386c9a8a6b654f105bbe44ec2d', '85a358e76abc0dc9d688330ac0f21f4ee2a2e8c4c6a92768f3828529fdae8ebf'],
  ['f2ee41e2156ee1ed27c03869caec2ea909ae1c6292e1a554f17c4b9a88dac20e', '8386ff97c237a1526f609af13a8652b7f367ca81a481b0b1cb15351a5b575f32'],
  ['60eb4577df783bfd97a40370702fa97da612043e1e34a698895fde644917d23f', 'fb4d3daa028d82a047e48da8a5dce952c78225ccf864875b47f8c35a5ea23ceb'],
  ['11bdfeb6277ac09cdb64907d5c73c4d37e272500761977677bac2f29d3dd7b2c', '2041c00b56e433339808e97063c9a17bfc843a2aae9d74cbb30051d12107897e'],
  ['145159502f2be52418a0cc391be6ec6af332a44f253a5b093c0b7d7aa769c407', 'c14535d4f191fec65a12c5f824dd75a3d89351bfea2413f6cea18550d24051de'],
  ['71ff6aa379bb0cd30393e615642d98519cd1fd302169f834009839f081e2012e', '2862aead47f497dc99fc87dacffedb88a175e9de144ed88c2d54d319f066a7c8'],
  ['f3856012afcc3b035353189dc5cf5ce4d2da22192e0654f9f403e9e18fc08e03', '0a2b7157a2b2e830ddb6d02bcfbb2de1d1f8d11619819ecabac71dca4435036f'],
  ['aa5f626cbf939afee22fc54b80cd296f95eb34ad1e8a0431b6702e247061457d', '5580fd405b9ece9bce910394bbe793768efff5e3e931a667848a2edf75c2f851'],
  ['35f2bc90963839c15a23c253a4df69e7c6edb2fb975f2d663a3a998fe8b9a7e8', '365841166545c5c9afecaf6434def80c36b969a3af4fa0546bd64a6ec13c2e83'],
  ['849425c1c6bed5e1272d9210372c99836d512460964e536dee9dbcd9222c7fbc', 'fa3d7b91afbe335a83e29e8e23f030fe129d00ff6acddf31084e5ac4161774b0'],
  [vaultFingerprints.get(4), '72bf9957346c1c92e1ef9b0fd03838eb7b5d7b2039781138fb38a18055dcad05'],
  [vaultFingerprints.get(5), '9eb1b4991c798215bf8f9ab17142097d2e72a537456a81dc3b910f815a3b0dc0'],
  [directVaultFingerprints.get(4), 'b770ceed227a63453ff11eff3caeedf05eecd45cb47bdaf14cb90c64265d5cf8'],
  [directVaultFingerprints.get(5), 'd7ab5acda90020c332cf4471bb51c67ddd927013e0d8219c86f0a72dbc71f9e9'],
  [vaultFirstFingerprints.get(4), '1e8d4a38e6a83b120151e737595de9a7f048a6620fbef7fd332e489cfcdd4449'],
  [vaultFirstFingerprints.get(5), 'ecb80f628fdcf4c50daad7a796c6552f18e86819cfb8f69a329eae86af67b8d3'],
  [fingerprints.get(4), '44bacf92347853c407ec00168ad63c864f584064d129f16308585804874dd11e'],
  [fingerprints.get(5), '83e5cc566d2e1a5145fd7804f6cea10543180dfce7ac58a1dea5f5210417b04c'],
  [directFingerprints.get(4), '529aa4807ace07795ae9efe961b8fb8fc62c481d51f2992488a3056227f0581b'],
  [directFingerprints.get(5), 'd3fa0502a8760b7f18aef2c284c761038de66ac686930a1702a20a45a177cb56'],
  [blindFingerprints.get(4), '1b69da998129dc8bbda9c5d367d61c290b7c59952755f2dd1e28d605e3c4f372'],
  [blindFingerprints.get(5), '6d1101c59e7065d3211266dbbe8c179b1a0dd4a61d63581dd4998b73b847ac26'],
]);

// Assemble the exact legacy manifest and expected full-catalog fingerprints.
// Also used by the synchronous, offline history verifier before 0013.
export function legacyProfile(snapshot) {
  const rows = snapshot.filter(r => r.part === 0);
  const prefix = rows[4]?.name === ORACLE_MIGRATION ? 5 : 4;
  const path = candidatePaths.find(([suffix]) => rows.length === prefix + suffix.length &&
    suffix.every((name,i) => rows[prefix+i].name === name));
  const expected = path?.[1].get(prefix);
  if (!expected || rows.some(({id,name},i) => id !== i+1 || (i<prefix && name !== names[i]))) return null;
  const hashes = [...RELEASE_HASHES.slice(0,prefix),...path[0].map(name=>candidateHashes.get(name))];
  const manifest = rows.map(({name},i) => [name,hashes[i]]);
  const catalog = snapshot.filter(r => r.part === 1).map(({name,type,sql}) => [type,name,sql]);
  return {input:[manifest,catalog], digests:[expected,vaultCatalogs.get(expected)].filter(Boolean)};
}

// Standard D1 records names, not original SQL bytes. Check bytes BEFORE applying
// (db/init-local.mjs), and bind the actual DDL to that manifest at runtime.
// The Runner and production Worker never opt in. Rehearsals require 0013,
// so rolling back to an otherwise valid pre-joint database cannot pass.
export async function checkStandaloneD1(db, {jointCandidate = false,businessNetwork=null,requireV11=false} = {}) {
  if(requireV11 && !businessNetwork)return ['BUSINESS_PROFILE_REQUIRED'];
  if(businessNetwork)return jointCandidate?['CONFLICTING_PROFILES']:checkBusiness(db,businessNetwork,requireV11);
  const snapshot = await readD1Catalog(db, {jointCandidate: jointCandidate === true});
  const rows = snapshot.filter(r => r.part === 0);
  const missing = [];
  if (rows[0]?.name !== BASELINE_MIGRATION) missing.push('MIGRATION_BASELINE_MISSING');
  if (rows.at(-1)?.name === P3.name) {
    if (!rows.every((r,i) => r.id === i+1) ||
        !P3.paths.some(p => p.length === rows.length-1 && p.every((name,i) => rows[i].name === name))) {
      return [...missing,'MIGRATION_LATEST_MISMATCH'];
    }
    if (jointCandidate !== true) return ['JOINT_CANDIDATE_ONLY'];
    return checkJointSnapshot(db, snapshot, {closed: true});
  }
  const profile = legacyProfile(snapshot);
  if (!profile || jointCandidate === true) return [...missing,'MIGRATION_LATEST_MISMATCH'];
  if (!profile.digests.includes(await catalogDigest(profile.input))) return ['MIGRATION_SCHEMA_MISMATCH'];
  return checkStandaloneSeeds(db);
}
