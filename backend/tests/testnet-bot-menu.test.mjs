import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { TelegramBroadcaster } from '../src/tg-broadcaster.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { testnetBotMenu } from '../src/testnet-bot-menu.mjs';

const env = {
  A9_ENVIRONMENT: 'candidate', A9_NETWORK: 'testnet', A9_TG_BOT_HANDLE: 'A9_TestnetBot',
  A9_PUBLIC_ORIGIN: 'https://a9-v17-testnet-candidate.pages.dev', A9_TG_WEBHOOK_SECRET: 'local-fixture',
};
const phone = 'https://a9-v174-c-phone.348421501.workers.dev/#/';
const args = { env, botHandle: env.A9_TG_BOT_HANDLE, chatType: 'private', command: 'start', rawArg: '', isEn: false };

function fixture() {
  const calls = [];
  const socialStore = new SocialStore();
  let fail = false;
  const broadcaster = new TelegramBroadcaster({
    enabled: false, botToken: 'test', logger: { error() {} },
    fetchImpl: async (url, init) => {
      calls.push(new Request(url, init));
      return fail ? Response.json({ ok: false }, { status: 429 }) : Response.json({ ok: true, result: {} });
    },
  });
  const router = createApiRouter({ env, socialStore, broadcaster });
  const send = (text, update_id, language_code = 'zh') => router({
    method: 'POST', pathname: '/api/telegram/webhook',
    headers: { 'x-telegram-bot-api-secret-token': env.A9_TG_WEBHOOK_SECRET },
    body: { update_id, message: { text, message_id: 73, chat: { type: 'private', id: 101 }, from: { id: 101, language_code } } },
  });
  return { calls, socialStore, send, reject(value) { fail = value; } };
}

test('private testnet welcome uploads the Pulse JPEG with one green action and no tracking data', async () => {
  const { calls, socialStore, send } = fixture();
  assert.equal((await send('/start@A9_TestnetBot invite_777888', 1001)).status, 200);
  assert.equal(socialStore.getReferrer('101'), '777888');
  assert.equal(socialStore.getNotificationPrefs('101').settlementPush, true);
  assert.equal((await send('/start', 1001)).body.data.duplicate, true);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/bottest/sendPhoto');
  const body = await calls[0].formData();
  assert.equal(body.get('chat_id'), '101');
  assert.equal(body.has('reply_to_message_id'), false);
  assert.match(body.get('caption'), /测试网.*\/rules/);
  assert.match(body.get('caption'), /请勿转入真实资金/);
  const image = body.get('photo');
  assert.equal(image.type, 'image/jpeg');
  assert.ok(image.size > 10000 && image.size < 180000);
  assert.deepEqual([...new Uint8Array(await image.slice(0, 3).arrayBuffer())], [255, 216, 255]);
  const keyboard = JSON.parse(body.get('reply_markup')).inline_keyboard;
  assert.deepEqual(keyboard.map(row => row.map(b => b.text)), [['进入冲关'], ['金库', '市场'], ['战队', 'A9 官网']]);
  assert.deepEqual(keyboard.flat().map(b => b.style).filter(Boolean), ['success']);
  assert.deepEqual(keyboard.flat().map(b => b.web_app?.url || b.url),
    [...['round', 'vault', 'market', 'team'].map(p => phone + p + '?from=bot'), 'https://a9.lat']);
  assert.doesNotMatch(body.get('reply_markup'), /777888/);
});

test('all private command shortcuts point to real phone pages, never shared round data', async () => {
  const { send, calls } = fixture();
  const routes = { status: 'round', market: 'market', profile: 'vault', team: 'team', rules: 'round', help: 'round' };
  for (const lang of ['zh', 'en-US']) {
    for (const [cmd, page] of Object.entries(routes)) {
      assert.equal((await send('/' + cmd, 2000 + calls.length, lang)).status, 200);
      const request = calls.at(-1);
      assert.ok(request.url.endsWith('/sendMessage'));
      const reply = await request.json();
      assert.equal(reply.reply_to_message_id, 73);
      assert.match(reply.text, lang === 'zh' ? /测试资产/ : /Test assets only/);
      assert.equal(reply.reply_markup.inline_keyboard[0][0].web_app.url, phone + page + '?from=bot');
    }
  }
});

test('English menus, historical routes, invalid hints and non-target isolation', () => {
  for (const [rawArg, route] of Object.entries({
    claim: 'vault', profile: 'vault', a9_market: 'market', orders: 'orders', team: 'team',
    warmup: 'round', rules: 'round', invite_88888: 'round', constructor: 'round', 'vault?extra': 'round',
  })) {
    const menu = testnetBotMenu({ ...args, isEn: true, rawArg });
    assert.match(menu.replyText, /Testnet/);
    const buttons = menu.inlineKeyboard.flat();
    assert.equal(buttons[0].web_app.url, phone + route + '?from=bot');
    assert.equal(new Set(buttons.map(b => b.web_app?.url || b.url)).size, 5);
    assert.ok(buttons.every(b => b.text.length <= 12));
  }
  for (const except of [{ chatType: 'supergroup' }, { botHandle: 'A9_TonBot' }, { botHandle: 'Other_TestBot' },
    ...[{ A9_ENVIRONMENT: 'production' }, { A9_NETWORK: 'mainnet' }, { A9_PUBLIC_ORIGIN: 'https://example.org' }]
      .map(change => ({ env: { ...env, ...change } }))]) {
    assert.equal(testnetBotMenu({ ...args, ...except }), null);
  }
});

test('failed upload leaves the original update retryable without a second unsolicited message', async () => {
  const f = fixture();
  f.reject(true);
  assert.equal((await f.send('/start', 5000)).status, 503);
  assert.equal(f.calls.length, 1);
  f.reject(false);
  assert.equal((await f.send('/start', 5000)).status, 200);
  assert.equal((await f.send('/start', 5000)).body.data.duplicate, true);
  assert.equal(f.calls.length, 2);
});
