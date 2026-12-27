import test from 'node:test';
import assert from 'node:assert/strict';
import { accountSection } from './js/vault-account.js';

const zh = text => text;
const en = (_,text) => text;
const sample = Object.freeze({
  phase:'signed-in', wallet:'fixture-wallet', balanceRaw:789000000001n, gramNano:932000000007n,
  cardCount:5678, claimableRaw:654000000003n, error:null,
});
const render = (state, t = zh) => accountSection({...sample, ...state}, t);
const values = html => Array.from(html.matchAll(/<dd[^>]*>([^<]+)<\/dd>/g), m => m[1]);
const actions = html => Array.from(html.matchAll(/data-account="([^"]+)"/g), m => m[1]);

test('signed in displays complete integer-based amounts and only refresh and logout', () => {
  for (const t of [zh,en]) {
    const html = accountSection(sample, t);
    assert.deepEqual(actions(html), ['retry', 'logout']);
    assert.deepEqual(values(html), ['789.000000001','932.000000007','5,678','654.000000003']);
    assert.match(html,/fixture-wallet/);
    assert.match(html,/GRAM/);
    assert.match(html,/A9/);
    assert.match(html,t === zh ? /退出登录/ : /Sign out/);
  }
  const huge = 9876543210123456789876543210123456789n;
  assert.deepEqual(values(render({balanceRaw:huge,gramNano:1n,claimableRaw:0n,cardCount:0})),
    ['9,876,543,210,123,456,789,876,543,210.123456789','0.000000001','0','0']);
});

test('unknown, invalid and zero values are distinct per field', () => {
  for (const empty of [null,undefined,-1n,NaN,1.25,'1000']) {
    const state = {balanceRaw:empty, gramNano:empty, claimableRaw:empty, cardCount:empty};
    assert.deepEqual(values(render(state)), Array(4).fill('待核实'));
    assert.deepEqual(values(render(state,en)), Array(4).fill('Unverified'));
  }
  assert.deepEqual(values(render({balanceRaw:0n, gramNano:null, cardCount:Number.MAX_SAFE_INTEGER+1, claimableRaw:42n})),
    ['0','待核实','待核实','0.000000042']);
});

test('busy and signed-out phases never display residual wallet or amounts', () => {
  for (const phase of ['checking','connecting','signing-out','signed-out','error','unexpected']) {
    for (const t of [zh,en]) {
      const html = render({phase,error:'internal-detail'},t);
      assert.doesNotMatch(html,/fixture-wallet|internal-detail|789\.000|932\.000|5,678|654\.000/);
      assert.deepEqual(values(html),Array(4).fill(t === zh ? '待核实':'Unverified'));
      const busy = ['checking','connecting','signing-out'].includes(phase);
      assert.ok(html.includes('aria-busy="'+busy+'"'));
      assert.deepEqual(actions(html), busy ? [] : [phase === 'signed-out' ? 'login' : 'retry']);
      if (busy) assert.doesNotMatch(html,/<button/);
      if (phase === 'connecting') assert.match(html,t === zh ? /拒绝/ : /Reject/);
    }
  }
  for (const wallet of [null,undefined,' ',0]) {
    const html = render({wallet});
    assert.match(html,/role="alert"/);
    assert.deepEqual(actions(html),['retry']);
    assert.deepEqual(values(html),Array(4).fill('待核实'));
  }
});

test('errors stay private, wallet text cannot add controls, viewing never offers a payment action', () => {
  const html = render({wallet:'<button>&</button>', error:'private diagnostic'});
  assert.match(html,/&lt;button&gt;&amp;&lt;\/button&gt;/);
  assert.match(html,/role="alert"/);
  assert.doesNotMatch(html,/private diagnostic/);
  for (const phase of ['signed-in','signed-out','checking','connecting','signing-out','error']) {
    const view = render({phase},en);
    assert.match(view,/Payments and claims are disabled/);
    assert.doesNotMatch(view,/[\u4e00-\u9fff]|<form|<input|<a\s|data-action=|onclick=/);
    assert.equal((view.match(/<button/g) || []).length, actions(view).length);
    assert.ok(actions(view).every(action => ['login','retry','logout'].includes(action)));
  }
});

test('C account splitReceipt separates unknown, latest-8-round claimable subtotal and unverified wallet receipt', () => {
  // 1) 无票据（最近 2 轮小计为 0，实收保持待核实）
  const noTicketZh = render({
    splitReceipt: true,
    claimableRaw: 0n,
    receivedRaw: null,
    ticketScan: { maxRounds: 8, currentRoundId: 2, roundStart: 1, roundEnd: 2, scannedRounds: 2, ticketCount: 0, hasOlderRoundsNotScanned: false },
  }, zh);
  assert.deepEqual(values(noTicketZh), ['789.000000001', '932.000000007', '5,678', '0', '待核实']);
  assert.match(noTicketZh, /最近最多 8 轮小计/);
  assert.match(noTicketZh, /钱包实收 A9/);
  assert.match(noTicketZh, /第 1–2 轮.*没有锁仓记录时显示 0.*一笔查不到或还在处理.*待核实.*可领金额不代表钱包已收到/);

  // 2) 超出 8 轮：明确标注第 3–10 轮范围，绝不将 8 轮小计说成全部历史
  const over8Zh = render({
    splitReceipt: true,
    claimableRaw: 200_000_000_000n,
    receivedRaw: null,
    ticketScan: { maxRounds: 8, currentRoundId: 10, roundStart: 3, roundEnd: 10, scannedRounds: 8, ticketCount: 1, hasOlderRoundsNotScanned: true },
  }, zh);
  assert.deepEqual(values(over8Zh), ['789.000000001', '932.000000007', '5,678', '200', '待核实']);
  assert.match(over8Zh, /data-ticket-scope="truncated"/);
  assert.match(over8Zh, /只算第 3–10 轮已核实的金额（最近最多 8 轮）。更早的轮次不计入，这不是历史总额。钱包实收需另查，目前待核实/);

  const over8En = render({
    splitReceipt: true,
    claimableRaw: 200_000_000_000n,
    receivedRaw: null,
    ticketScan: { maxRounds: 8, currentRoundId: 10, roundStart: 3, roundEnd: 10, scannedRounds: 8, ticketCount: 1, hasOlderRoundsNotScanned: true },
  }, en);
  assert.deepEqual(values(over8En), ['789.000000001', '932.000000007', '5,678', '200', 'Unverified']);
  assert.match(over8En, /Only verified amounts for rounds 3–10 count \(up to the last 8 rounds\).*Older rounds are excluded.*not a lifetime total.*Wallet receipts are checked separately and remain unverified/);

  // 3) 节点失败 / 未知：可领与实收均显示待核实并带告警提示
  const failedZh = render({
    splitReceipt: true,
    claimableRaw: null,
    receivedRaw: null,
    ticketScan: null,
    error: 'partial',
  }, zh);
  assert.deepEqual(values(failedZh), ['789.000000001', '932.000000007', '5,678', '待核实', '待核实']);
  assert.match(failedZh, /只查最近最多 8 轮。可领金额不含更早的轮次。钱包实收需另查，目前待核实/);
  assert.match(failedZh, /部分数据未能更新/);
});
