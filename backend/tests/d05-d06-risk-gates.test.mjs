// D-05 / D-06 regression: reviewed A9 inventory thresholds and the unified
// new-checkout front gate (Runner heartbeat + fresh inventory + hard stop).
//
// D-05: 1,000,000 A9 is the business hard stop (Worker); 2,500 A9 is the Runner's
// executable floor (payout-daemon). 3,000,000 A9 is an operator alert line only.
// The hard stop is an AND condition with the per-SKU requiredA9Raw check.
// D-06: every new-risk checkout path shares the gate. Claims, early exits, order
// lookup, after-sale confirmations and refunds are outside newCheckout and stay open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedCheckout } from './helpers/checkout-worker.mjs';
import { privateClient } from '../../packages/pulse/transactions/client.js';
import {
  A9_HARD_STOP_DEFAULT_RAW, A9_MAX_SINGLE_ORDER_A9_RAW, A9_PRESALE_MIN_DEFAULT_RAW,
  inventoryThresholdErrors, resolveInventoryHardStop, resolvePresaleMinA9Raw,
} from '../src/live-funds.mjs';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { newCheckout } from '../src/v175/checkout.mjs';

const A9 = 1_000_000_000n;
const raw = a9 => (BigInt(a9) * A9).toString();
const rawBig = a9 => BigInt(a9) * A9;

test('D-05 reviewed thresholds: 1,000,000 A9 hard stop, 2,500 A9 Runner floor, hard stop >= floor and <= low line', () => {
  // The constants must follow the reviewed catalogue (legendary is the largest single order).
  const maxSingle = Object.values(CHEST_MALL_CATALOG)
    .map(sku => BigInt(sku.baseA9Raw) + BigInt(sku.maxBoostA9Raw || '0'))
    .reduce((a, b) => (a > b ? a : b), 0n);
  assert.equal(maxSingle, A9_MAX_SINGLE_ORDER_A9_RAW);
  assert.equal(maxSingle, 1_025_000n * A9, 'chest_legendary single-order A9 demand');
  assert.equal(A9_HARD_STOP_DEFAULT_RAW, rawBig(1_000_000));
  assert.equal(A9_PRESALE_MIN_DEFAULT_RAW, rawBig(2_500));

  // Valid values: the default pair and the low-water boundary.
  assert.deepEqual(inventoryThresholdErrors({
    hardStopA9Raw: raw(1_000_000), presaleMinA9Raw: raw(2_500), lowInventoryA9Raw: raw(3_000_000),
  }), []);
  assert.deepEqual(inventoryThresholdErrors({ hardStopA9Raw: raw(2_500), presaleMinA9Raw: raw(2_500) }), []);

  // Missing / non-integer / zero / negative / fractional values fail.
  for (const bad of [undefined, null, '', ' ', '0', '-1', '1000000000000000.5', '1e15', 'abc', 1000000000000000]) {
    assert.ok(inventoryThresholdErrors({ hardStopA9Raw: bad }).length > 0, `hardStop ${String(bad)} must be rejected`);
  }
  // Below the Runner executable floor (2,500 A9) fails.
  assert.ok(inventoryThresholdErrors({ hardStopA9Raw: raw(2_499) }).some(error => />= A9_PRESALE_MIN_A9_RAW/.test(error)));
  assert.ok(inventoryThresholdErrors({ hardStopA9Raw: raw(1_000) }).length > 0);
  // Optional low-water line: hard stop may be at/below it, never above it.
  assert.deepEqual(inventoryThresholdErrors({ hardStopA9Raw: raw(3_000_000), lowInventoryA9Raw: raw(3_000_000) }), []);
  assert.ok(inventoryThresholdErrors({ hardStopA9Raw: raw(3_000_001), lowInventoryA9Raw: raw(3_000_000) })
    .some(error => /<= lowInventoryA9Raw/.test(error)));
  assert.ok(inventoryThresholdErrors({ hardStopA9Raw: raw(1_000_000), lowInventoryA9Raw: 'bad' }).length > 0);
  // The hard stop is NOT required to cover the largest single SKU: per-SKU checks are a
  // separate AND condition (legendary at 1,025,000 A9 is still rejected by its own check).
  assert.deepEqual(inventoryThresholdErrors({ hardStopA9Raw: raw(1_000_000), lowInventoryA9Raw: raw(3_000_000) }), []);

  // Runtime resolution: production without the variable fails closed; legacy
  // non-production keeps the reviewed default; malformed values always fail.
  assert.equal(resolveInventoryHardStop({ A9_ENVIRONMENT: 'production' }).ok, false);
  assert.equal(resolveInventoryHardStop({ A9_ENVIRONMENT: 'production' }).code, 'INVENTORY_HARD_STOP_UNCONFIGURED');
  assert.equal(resolveInventoryHardStop({ A9_ENVIRONMENT: 'production', A9_HARD_STOP_A9_RAW: 'bad' }).code, 'INVENTORY_HARD_STOP_INVALID');
  assert.deepEqual(resolveInventoryHardStop({ A9_ENVIRONMENT: 'production', A9_HARD_STOP_A9_RAW: raw(1_000_000) }),
    { ok: true, value: A9_HARD_STOP_DEFAULT_RAW });
  assert.equal(resolveInventoryHardStop({}).value, A9_HARD_STOP_DEFAULT_RAW);
  assert.equal(resolvePresaleMinA9Raw({}), A9_PRESALE_MIN_DEFAULT_RAW);
  assert.equal(resolvePresaleMinA9Raw({ A9_PRESALE_MIN_A9_RAW: raw(5_000) }), rawBig(5_000));
  assert.equal(resolvePresaleMinA9Raw({ A9_PRESALE_MIN_A9_RAW: 'bad' }), A9_PRESALE_MIN_DEFAULT_RAW);
});

test('D-06 newCheckout matrix: new risk only; claims, exits, after-sale and lookups stay outside', () => {
  const newRisk = [
    ['/api/presale/intent', undefined],
    ['/api/cards/payment-intents', undefined],
    ['/api/cards/fuse', undefined],
    ['/api/market/official-cap', undefined],
    ['/api/cards/stake-intent', undefined],
    ['/api/cards/stake-intent/qsi_000000000001/signing-prepare', undefined],
    ['/api/market/listings', undefined],
    ['/api/market/listings/listing_1/lock', undefined],
    ['/api/market/listings/listing_1/payment-prepare', undefined],
    ['/api/wallet/signing-review', 'card_fuse'],
    ['/api/wallet/signing-review', 'official_cap'],
    ['/api/wallet/signing-review', 'card_market'],
    ['/api/wallet/signing-review', 'presale'],
    ['/api/wallet/signing-review', 'stake'],
  ];
  for (const [path, action] of newRisk) assert.equal(newCheckout(path, action), true, `${path} ${action ?? ''}`);
  for (const [path, action] of [
    ['/api/wallet/signing-review', 'claim'],
    ['/api/wallet/signing-review', 'early_exit'],
    ['/api/presale/orders/x/cancel', undefined],
    ['/api/cards/payment-intents/qpi_abc/confirm', undefined],
    ['/api/market/listings/listing_1/confirm', undefined],
    ['/api/cards/stake-verify', undefined],
    ['/api/cards/stake-intent/x/cancel', undefined],
    ['/api/market/listings/listing_1', undefined], // GET/DELETE listing reads/cancel; PATCH new risk is handled separately
  ]) assert.equal(newCheckout(path, action), false, `${path} ${action ?? ''} must not be a new-checkout path`);
});

test('D-05/D-06 HTTP: hard stop blocks below 1,000,000 A9; at/above it ordinary SKUs pass; legendary is stopped by its per-SKU requirement', async t => {
  const api = await isolatedCheckout(t);
  // The rate limiter is not under test here; its module-global buckets are shared by
  // every fixture in this process, so disable it for the request matrix.
  api.env.A9_RATE_LIMIT_DISABLED = '1';
  api.env.A9_SHARED_RATE_LIMIT_D1 = '0';
  api.env.A9_REQUIRE_SHARED_RATE_LIMIT = '0';
  const web = 'https://a9.lat';
  const client = privateClient({ surface: 'web', origin: web, request: api.transport(web) });
  t.after(() => client.clear());
  await client.login(api.connect(web));

  async function setInventory(a9AvailableRaw) {
    const row = await api.DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first();
    const meta = JSON.parse(row.meta_json);
    meta.inventory.presale.a9AvailableRaw = String(a9AvailableRaw);
    meta.inventory.presale.fetchedAt = Math.floor(Date.now() / 1000);
    await api.DB.prepare("UPDATE runner_heartbeats SET last_seen_at=unixepoch(), meta_json=? WHERE runner_id='isolated'")
      .bind(JSON.stringify(meta)).run();
  }
  const orders = async () => (await api.DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n;
  const intent = (skuId, key) => client.post('/api/presale/intent',
    { walletAddress: api.wallet, skuId, openMode: 'INSTANT' }, key);
  const expectCode = (promise, code) => assert.rejects(promise, error => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });

  // Below the 1,000,000 A9 business hard stop: every new paid entry is refused with the
  // explicit hard-stop code, and no order is created.
  await setInventory(999_999n * A9);
  const before = await orders();
  await expectCode(intent('chest_bronze', 'd05-below-hard-stop'), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectCode(client.post('/api/wallet/signing-review', { action: 'card_fuse' }), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectCode(client.post('/api/wallet/signing-review', { action: 'stake' }), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectCode(client.post('/api/cards/payment-intents', { kind: 'FUSE' }), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectCode(client.post('/api/market/official-cap', { tier: 'T1' }), 'HOT_WALLET_BELOW_HARD_STOP');
  assert.equal(await orders(), before, 'no order may be created below the hard stop');

  // Exactly at the hard stop: ordinary SKUs pass (hard-stop floor is inclusive).
  await setInventory(1_000_000n * A9);
  const bronzeAtFloor = await intent('chest_bronze', 'd05-at-hard-stop');
  assert.match(bronzeAtFloor.orderId, /^[a-f0-9]{32}$/);

  // 1,010,000 A9 is above the hard stop but below legendary's 1,025,000 A9 requirement:
  // an ordinary SKU is accepted while the legendary SKU is refused by its per-SKU check
  // (NOT silently treated as a hard-stop breach).
  await setInventory(1_010_000n * A9);
  const bronzeAbove = await intent('chest_bronze', 'd05-above-hard-stop-bronze');
  assert.match(bronzeAbove.orderId, /^[a-f0-9]{32}$/);
  await expectCode(intent('chest_legendary', 'd05-above-hard-stop-legendary'), 'HOT_WALLET_LOW_INVENTORY');

  // The 3,000,000 A9 low-water line is an operator alert only, not an automatic stop:
  // 2,000,000 A9 is below it and above the hard stop, so new orders still pass.
  await setInventory(2_000_000n * A9);
  const bronzeBelowAlert = await intent('chest_bronze', 'd05-below-alert-line');
  assert.match(bronzeBelowAlert.orderId, /^[a-f0-9]{32}$/);
  assert.equal(await orders(), before + 3);
});

test('D-06 HTTP: stale Runner heartbeat blocks card/fuse/official-cap/market/stake; claim, early_exit and order lookup stay available', async t => {
  const api = await isolatedCheckout(t);
  // The rate limiter is not under test here; its module-global buckets are shared by
  // every fixture in this process, so disable it for the request matrix.
  api.env.A9_RATE_LIMIT_DISABLED = '1';
  api.env.A9_SHARED_RATE_LIMIT_D1 = '0';
  api.env.A9_REQUIRE_SHARED_RATE_LIMIT = '0';
  const web = 'https://a9.lat';
  const client = privateClient({ surface: 'web', origin: web, request: api.transport(web) });
  t.after(() => client.clear());
  await client.login(api.connect(web));

  const order = await client.post('/api/presale/intent',
    { walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' }, 'd06-healthy-before-stale');
  assert.match(order.orderId, /^[a-f0-9]{32}$/);

  const restoreMeta = async (mutate) => {
    const row = await api.DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first();
    const meta = JSON.parse(row.meta_json);
    if (mutate) mutate(meta);
    return { meta, text: JSON.stringify(meta) };
  };
  // Stale heartbeat (> max age), inventory snapshot otherwise unchanged.
  const stale = await restoreMeta(meta => { meta.inventory.presale.fetchedAt = Math.floor(Date.now() / 1000); });
  await api.DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1, meta_json=? WHERE runner_id='isolated'").bind(stale.text).run();

  const expectGate = (promise, code = 'PAYOUT_RUNNER_OFFLINE') => assert.rejects(promise, error => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });

  // Every new-risk path is refused at the unified front gate before the route runs.
  await expectGate(client.post('/api/presale/intent',
    { walletAddress: api.wallet, skuId: 'chest_bronze', openMode: 'INSTANT' }, 'd06-stale-presale'));
  await expectGate(client.post('/api/cards/payment-intents', { kind: 'FUSE' }));
  await expectGate(client.post('/api/cards/fuse', {}));
  await expectGate(client.post('/api/market/official-cap', { tier: 'T1' }));
  await expectGate(client.post('/api/cards/stake-intent', {}));
  await expectGate(client.post('/api/cards/stake-intent/qsi_000000000001/signing-prepare', {}));
  await expectGate(client.post('/api/market/listings', {}));
  await expectGate(client.post('/api/market/listings/listing_1/lock', {}));
  await expectGate(client.post('/api/market/listings/listing_1/payment-prepare', {}));
  await expectGate(client.patch('/api/market/listings/listing_1', { priceA9Raw: '1' }));
  for (const action of ['presale', 'card_fuse', 'official_cap', 'card_market', 'stake']) {
    await expectGate(client.post('/api/wallet/signing-review', { action }));
  }

  // Claims and early exits are NOT new-checkout paths: with the same stale heartbeat
  // they reach normal signing validation (and fail only because this fixture has no
  // claimable position), never with a Runner/inventory gate code or channel refusal.
  const gateCodes = new Set([
    'PAYOUT_RUNNER_OFFLINE', 'HOT_WALLET_LOW_INVENTORY', 'HOT_WALLET_BELOW_HARD_STOP',
    'INVENTORY_SNAPSHOT_UNAVAILABLE', 'INVENTORY_SNAPSHOT_STALE', 'INVENTORY_SNAPSHOT_MISMATCH',
    'INVENTORY_HARD_STOP_UNCONFIGURED', 'INVENTORY_HARD_STOP_INVALID', 'CHECKOUT_CHANNEL_CLOSED',
  ]);
  for (const action of ['claim', 'early_exit']) {
    let error = null;
    try { await client.post('/api/wallet/signing-review', { action }); } catch (caught) { error = caught; }
    assert.ok(error, `${action} must still reach signing validation with a stale Runner`);
    assert.equal(gateCodes.has(error.code), false, `${action} must not be blocked by the new-payment gate (got ${error.code})`);
  }

  // Order lookup, card list and payment-intent list are reads and stay open.
  const listed = await client.get('/api/presale/orders/' + encodeURIComponent(api.wallet));
  assert.ok(Array.isArray(listed));
  assert.ok(listed.some(entry => entry.orderId === order.orderId), 'existing order remains queryable while the Runner is stale');
  const mine = await client.get('/api/cards/mine');
  assert.ok(Array.isArray(mine.cards));
  const intents = await client.get('/api/cards/payment-intents');
  assert.ok(Array.isArray(intents.items));

  // Conservative D-06 policy for non-Runner-payout paths: fresh heartbeat but inventory
  // below the hard stop still refuses card/fuse/market/stake new risk.
  const low = await restoreMeta(meta => {
    meta.inventory.presale.a9AvailableRaw = String(999_999n * A9);
    meta.inventory.presale.fetchedAt = Math.floor(Date.now() / 1000);
  });
  await api.DB.prepare("UPDATE runner_heartbeats SET last_seen_at=unixepoch(), meta_json=? WHERE runner_id='isolated'").bind(low.text).run();
  await expectGate(client.post('/api/cards/payment-intents', { kind: 'FUSE' }), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectGate(client.post('/api/cards/stake-intent', {}), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectGate(client.post('/api/market/official-cap', { tier: 'T1' }), 'HOT_WALLET_BELOW_HARD_STOP');
  await expectGate(client.post('/api/wallet/signing-review', { action: 'card_market' }), 'HOT_WALLET_BELOW_HARD_STOP');
  // ... and the same low inventory does not block existing order lookup.
  const listedAgain = await client.get('/api/presale/orders/' + encodeURIComponent(api.wallet));
  assert.ok(listedAgain.some(entry => entry.orderId === order.orderId));
});
