// D-13 渠道边界：Telegram 批准的 mini（app.a9.lat Bearer）通道必须绑定经 A9_BOT_TOKEN
// 验签的 Telegram 身份；普通浏览器/未绑定钱包的 Bearer 会话不得仅凭 Origin 走 mini 支付。
// web（a9.lat Cookie）与 mini 批准保持相互独立。
import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedCheckout } from './helpers/checkout-worker.mjs';
import { privateClient } from '../../packages/pulse/transactions/client.js';

const APP = 'https://app.a9.lat';
const WEB = 'https://a9.lat';
const input = (wallet, key) => ({ walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT', idempotencyKey: key });

test('未绑定 Telegram 的普通浏览器 Bearer 会话不能走 mini 新支付（服务端默认安全）', async (t) => {
  const api = await isolatedCheckout(t);
  const mini = privateClient({ surface: 'mini', origin: APP, request: api.transport(APP, { telegramUserId: null }) });
  t.after(() => mini.clear());
  // 无 initData 仍可登录/查询（兼容只读），但没有任何 Telegram 绑定。
  const me = await mini.login(api.connect(APP));
  assert.equal(me.walletKey, api.wallet);
  assert.equal((await mini.get('/api/auth/session')).telegramBound, false);
  const bindings = await api.DB.prepare('SELECT COUNT(*) AS n FROM wallet_bindings').first();
  assert.equal(bindings.n, 0, '未提供 initData 的登录不得建立 Telegram 绑定');

  api.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  await assert.rejects(
    mini.post('/api/presale/intent', input(api.wallet), 'd13-unbound-1'),
    (error) => {
      assert.equal(error.code, 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA');
      return true;
    },
  );
  assert.equal((await api.DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n, 0,
    '被拒绝的请求不得创建订单');
  // 新风险签名入口同样被渠道边界拦住（不是 SIGNING_/INVALID_SIGNING_REQUEST）。
  await assert.rejects(
    mini.post('/api/wallet/signing-review', { action: 'presale' }),
    (error) => error.code === 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA',
  );
});

test('登录时透传经真实 HMAC 验签的 telegramInitData 才建立绑定并允许 mini 支付', async (t) => {
  const api = await isolatedCheckout(t);
  const mini = privateClient({ surface: 'mini', origin: APP, request: api.transport(APP, { telegramUserId: '7001' }) });
  t.after(() => mini.clear());
  const me = await mini.login(api.connect(APP));
  assert.equal(me.walletKey, api.wallet);
  assert.equal(me.telegramBound, true, '登录响应应回显 telegramBound');
  assert.equal(me.telegramUserId, '7001');
  assert.equal((await mini.get('/api/auth/session')).telegramBound, true);
  const binding = await api.DB.prepare('SELECT tg_user_id FROM wallet_bindings WHERE wallet_key = ?').bind(api.wallet).first();
  assert.equal(String(binding.tg_user_id), '7001');

  api.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  const order = await mini.post('/api/presale/intent', input(api.wallet), 'd13-bound-1');
  assert.match(order.orderId, /^[0-9a-f]{32}$/);
  assert.equal((await api.DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n, 1);
  // 已绑定会话的签名复核通过渠道闸门，进入业务校验（空请求体 -> INVALID_SIGNING_REQUEST 等）。
  await assert.rejects(
    mini.post('/api/wallet/signing-review', { action: 'presale' }),
    (error) => {
      assert.notEqual(error.code, 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA');
      assert.notEqual(error.code, 'CHECKOUT_CHANNEL_CLOSED');
      return true;
    },
  );
});

test('无效/伪造 initData 在登录时 fail-closed，不签发会话也不建立绑定', async (t) => {
  const api = await isolatedCheckout(t);
  const mini = privateClient({ surface: 'mini', origin: APP, request: api.transport(APP, { initData: 'hash=' + 'a'.repeat(64) + '&auth_date=1&user=%7B%22id%22%3A7001%7D' }) });
  t.after(() => mini.clear());
  await assert.rejects(mini.login(api.connect(APP)), (error) => {
    assert.equal(error.code, 'TELEGRAM_INIT_DATA_INVALID');
    return true;
  });
  assert.equal((await api.DB.prepare('SELECT COUNT(*) AS n FROM wallet_bindings').first()).n, 0);
  assert.equal((await api.DB.prepare('SELECT COUNT(*) AS n FROM auth_wallet_sessions').first()).n, 0);
});

test('同一钱包不能绑定到第二个 Telegram 身份（TELEGRAM_LINK_CONFLICT）', async (t) => {
  const api = await isolatedCheckout(t);
  const first = privateClient({ surface: 'mini', origin: APP, request: api.transport(APP, { telegramUserId: '7001' }) });
  t.after(() => first.clear());
  await first.login(api.connect(APP));
  const second = privateClient({ surface: 'mini', origin: APP, request: api.transport(APP, { telegramUserId: '7002' }) });
  t.after(() => second.clear());
  await assert.rejects(second.login(api.connect(APP)), (error) => {
    assert.equal(error.code, 'TELEGRAM_LINK_CONFLICT');
    return true;
  });
  const rows = await api.DB.prepare('SELECT tg_user_id FROM wallet_bindings').all();
  assert.deepEqual(rows.results.map((r) => String(r.tg_user_id)), ['7001']);
});

test('web 与 mini 批准相互独立：web 批准不借给 mini，mini 批准不借给 web cookie', async (t) => {
  const api = await isolatedCheckout(t);
  const web = privateClient({ surface: 'web', origin: WEB, request: api.transport(WEB) });
  const mini = privateClient({ surface: 'mini', origin: APP, request: api.transport(APP) });
  t.after(() => { web.clear(); mini.clear(); });
  await web.login(api.connect(WEB));
  await mini.login(api.connect(APP));

  // 仅 web 批准：mini（即使已绑定 Telegram）不能支付，web 可以。
  api.env.A9_WEB_CHECKOUT_APPROVED = '1';
  api.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '0';
  await assert.rejects(mini.post('/api/presale/intent', input(api.wallet), 'd13-web-only-mini'), (e) => e.code === 'CHECKOUT_CHANNEL_CLOSED');
  const webOrder = await web.post('/api/presale/intent', input(api.wallet), 'd13-web-only-web');
  assert.match(webOrder.orderId, /^[0-9a-f]{32}$/);

  // 仅 mini 批准：web cookie 不能支付，已绑定 Telegram 的 mini 可以。
  api.env.A9_WEB_CHECKOUT_APPROVED = '0';
  api.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  await assert.rejects(web.post('/api/presale/intent', input(api.wallet), 'd13-mini-only-web'), (e) => e.code === 'CHECKOUT_CHANNEL_CLOSED');
  const miniOrder = await mini.post('/api/presale/intent', input(api.wallet), 'd13-mini-only-mini');
  assert.match(miniOrder.orderId, /^[0-9a-f]{32}$/);
  const orders = await api.DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first();
  assert.equal(orders.n, 2);
});
