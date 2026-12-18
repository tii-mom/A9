// A9 跨模块/端到端验证样本（无需网络/项目外依赖）：合约常量 ↔ 后端适配 ↔ 运营阈值 ↔ 前端配置 的一致性，
// 以及最低 GRAM 预算/上线顺序与“只读交付物不含密钥/无开关打开”的断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyArtifacts } from '../operations/lib/contracts.mjs';
import { validateConfig } from '../operations/lib/config.mjs';
import { computeBudget, LAUNCH_SEQUENCE } from '../operations/launch-budget.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifactsDir = join(REPO, 'contracts/v17.5');

test('contracts/v17.5 artifacts are pinned and ABI versions match the ops config', async () => {
  const cfg = JSON.parse(await readFile(join(REPO, 'operations/config/mainnet.example.json'), 'utf8'));
  const res = await verifyArtifacts(artifactsDir);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  for (const [name, expected] of Object.entries(cfg.contracts.expected)) {
    assert.equal(res.contracts[name].version, expected.version, name);
  }
  const rcAbi = JSON.parse(await readFile(join(artifactsDir, 'build/abi/RoundController.json'), 'utf8'));
  const getters = rcAbi.get_methods.map(m => m.name);
  for (const g of ['get_round', 'get_pending_deposit', 'get_pending_ticket_confirm', 'get_failed_payout', 'get_protocol_state']) {
    assert.ok(getters.includes(g), `missing getter ${g}`);
  }
  const ticketAbi = JSON.parse(await readFile(join(artifactsDir, 'build/abi/StakeTicket.json'), 'utf8'));
  const incoming = ticketAbi.incoming_messages.map(m => m.name ?? m.body_ty_idx);
  assert.ok(ticketAbi.get_methods.some(m => m.name === 'get_ticket_data'));
  assert.ok(incoming.length >= 5);
});

test('ops config gates are all closed by default and economics match owner decisions', async () => {
  const cfg = JSON.parse(await readFile(join(REPO, 'operations/config/mainnet.example.json'), 'utf8'));
  const v = validateConfig(cfg);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(cfg.gates.A9_PRESALE_OPEN, '0');
  assert.equal(cfg.gates.A9_CHEST_OPEN_ENABLED, '0');
  assert.equal(cfg.gates.A9_CARD_MARKET_ENABLED, '0');
  assert.equal(cfg.gates.A9_CARD_FUSE_ENABLED, '0');
  assert.equal(cfg.gates.A9_CARD_OFFICIAL_CAP_ENABLED, '0');
  assert.equal(cfg.gates.A9_CARD_STAKE_ENABLED, '0');
  assert.equal(cfg.gates.A9_BROADCAST_ENABLED, '0');
  assert.equal(cfg.gates.liveFundsEnabled, false);
  assert.equal(cfg.economics.p0UsdE8, '116000');
  assert.equal(cfg.economics.firstTargetUsdE8, '174000');
  assert.equal(cfg.economics.targetMultiplierBps, 15000);
  assert.equal(cfg.economics.rewardPoolRaw, '7000000000000000000');
  assert.equal(cfg.economics.teamPoolRaw, '1200000000000000000');
  assert.equal(cfg.initialMax, undefined);
  // 初始商城库存/池子不超过 1,000 万 A9
  assert.equal(BigInt(cfg.inventory.initialChestA9Raw), 10_000_000n * 10n ** 9n);
});

test('minimum GRAM plan and launch sequence are concrete', async () => {
  const cfg = JSON.parse(await readFile(join(REPO, 'operations/config/mainnet.example.json'), 'utf8'));
  const b = computeBudget(cfg);
  assert.ok(b.rows.some(r => r.role === 'deployer' && r.minTonGram === 2.2));
  assert.ok(b.rows.some(r => r.role === 'treasury' && r.minTonGram === 1.1));
  assert.ok(b.rows.some(r => r.role === 'presaleHotWallet' && r.minTonGram === 0.2));
  assert.equal(b.planRequirement.totalRecommendedGram, '4.5');
  assert.equal(LAUNCH_SEQUENCE[0][0].startsWith('0.'), true);
  assert.ok(LAUNCH_SEQUENCE.at(-1)[1].includes('reconcile'));
});

test('Pulse mainnet release assets include metadata and no demo/testnet leak', async () => {
  const release = await readFile(join(REPO, 'packages/pulse/release.mjs'), 'utf8');
  assert.ok(release.includes("metadataUri") || release.includes('a9.json'));
  assert.ok(release.includes("'https://api.a9.lat'"));
  assert.ok(!release.includes('releaseAccount'), 'testnet account surface must stay removed');
  const pkgProtocol = await readdir(join(REPO, 'packages/protocol'));
  for (const f of ['a9.json', 'tonconnect-manifest.json', 'assets', 'terms.html', 'privacy.html', 'greenpaper-source.html']) {
    assert.ok(pkgProtocol.includes(f), `packages/protocol missing ${f}`);
  }
  const token = JSON.parse(await readFile(join(REPO, 'packages/protocol/a9.json'), 'utf8'));
  assert.equal(token.symbol, 'A9');
  assert.equal(String(token.decimals), '9');
});

test('repository candidate manifest (if present) matches the current pinned artifacts', async () => {
  const manifestPath = join(REPO, 'output/candidate-manifest.json');
  let text;
  try { await stat(manifestPath); text = await readFile(manifestPath, 'utf8'); } catch { return; }
  const manifest = JSON.parse(text);
  for (const [name, info] of Object.entries(manifest.contracts || {})) {
    const pinned = JSON.parse(await readFile(join(artifactsDir, `build/${name}.json`), 'utf8'));
    assert.equal(info.codeHash ?? info.hash, pinned.hash, name);
  }
});
