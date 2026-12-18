import { num, raw } from './money.js';
import { icon } from './primitives.js';

const escapeText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Only the signed-in state owns displayable account data. Inputs may still contain the previous snapshot.
export function accountSection(model, t) {
  const wallet = typeof model?.wallet === 'string' ? model.wallet.trim() : '';
  const signedIn = model?.phase === 'signed-in' && !!wallet;
  const busy = ['checking', 'connecting', 'signing-out'].includes(model?.phase);
  const signedOut = model?.phase === 'signed-out';
  const failed = !busy && !signedIn && !signedOut;
  const unknown = t('待核实', 'Unverified');
  const amount = value => typeof value === 'bigint' && value >= 0n ? raw(value) : unknown;
  const cards = signedIn && Number.isSafeInteger(model.cardCount) && model.cardCount >= 0
    ? num(model.cardCount) : unknown;

  let title, description, buttons = '';
  if (signedIn) {
    title = t('已登录', 'Signed in');
    description = `<bdi class="va-wallet" dir="ltr">${escapeText(wallet)}</bdi>`;
    buttons = `<button type="button" class="btn" data-account="retry">${t('刷新', 'Refresh')}</button>
      <button type="button" class="btn va-logout" data-account="logout">${t('退出登录', 'Sign out')}</button>`;
  } else if (signedOut) {
    title = t('未登录', 'Signed out');
    description = t('登录后查看你的钱包余额和冲关卡。', 'Sign in to see your balances and Quest Cards.');
    buttons = `<button type="button" class="btn" data-account="login">${icon('wallet', 19)}${t('钱包登录', 'Sign in with wallet')}</button>`;
  } else if (busy) {
    title = model.phase === 'checking' ? t('正在核对账户', 'Checking account')
      : model.phase === 'signing-out' ? t('正在退出登录', 'Signing out')
      : t('正在连接钱包', 'Connecting wallet');
    description = model.phase === 'connecting'
      ? t('请在钱包中确认登录。遇到转账请求请拒绝。', 'Confirm sign-in in your wallet. Reject any transfer request.')
      : t('请稍候…', 'Please wait…');
  } else {
    title = t('暂时无法核实账户', 'Account unavailable');
    description = t('账户信息已隐藏。请检查网络后重试。', 'Account details are hidden. Check your connection and try again.');
    buttons = `<button type="button" class="btn" data-account="retry">${t('重试', 'Retry')}</button>`;
  }

  const field = (label, value) => `<div><dt>${label}</dt><dd dir="auto">${value}</dd></div>`;
  const splitReceipt = model?.splitReceipt === true;
  const scan = signedIn && model?.ticketScan && typeof model.ticketScan === 'object' ? model.ticketScan : null;
  const maxRounds = Number.isSafeInteger(scan?.maxRounds) && scan.maxRounds > 0 ? scan.maxRounds : 8;
  const hasOlder = scan?.hasOlderRoundsNotScanned === true;
  const hasRange = Number.isSafeInteger(scan?.roundStart) && Number.isSafeInteger(scan?.roundEnd) && scan.roundEnd >= scan.roundStart;
  const claimableLabel = splitReceipt
    ? t(`可领取的 A9（最近最多 ${maxRounds} 轮小计）`, `Claimable A9 (latest ≤${maxRounds} rounds subtotal)`)
    : t('可领取的 A9', 'Claimable A9');
  const receivedRow = splitReceipt
    ? field(t('钱包实收 A9', 'Wallet received A9'), signedIn ? amount(model.receivedRaw) : unknown)
    : '';
  let scopeNote = '';
  if (splitReceipt && signedIn) {
    if (hasOlder && hasRange) {
      scopeNote = `<p class="va-note" data-ticket-scope="truncated">${t(
        `可领金额仅统计第 ${scan.roundStart}–${scan.roundEnd} 轮已核验票据小计（最近最多 ${maxRounds} 轮），未包含更早轮次，不代表全部历史可领总额。钱包实收须单独核验，当前保持“待核实”。`,
        `Claimable A9 reflects only verified tickets in rounds ${scan.roundStart}–${scan.roundEnd} (up to the latest ${maxRounds} rounds), excluding older rounds and not representing all historical rounds. Wallet receipt is tracked separately as Unverified.`,
      )}</p>`;
    } else if (scan && Number.isSafeInteger(scan.scannedRounds) && scan.scannedRounds > 0 && hasRange) {
      scopeNote = `<p class="va-note" data-ticket-scope="scanned">${t(
        `已按轮次核对第 ${scan.roundStart}–${scan.roundEnd} 轮（最近最多 ${maxRounds} 轮范围）的派生票据；无票据时小计为 0，任一票据读取失败或待处理时保持“待核实”。钱包实收独立列示，不以可领额代替。`,
        `Checked derived tickets for rounds ${scan.roundStart}–${scan.roundEnd} (within the latest ${maxRounds} rounds cap); zero tickets subtotal to 0, while failed or pending ticket checks stay Unverified. Wallet receipt is shown separately and never inferred from claimable amounts.`,
      )}</p>`;
    } else {
      scopeNote = `<p class="va-note" data-ticket-scope="cap">${t(
        `开启余额查询且合约存在已开轮次时，仅核对最近最多 ${maxRounds} 轮的派生票据小计，不等同于全部历史轮次；钱包实收独立列示并保持“待核实”。`,
        `When balance checks are enabled and rounds exist, only derived tickets from up to the latest ${maxRounds} rounds are subtotaled, never all historical rounds. Wallet receipt is shown separately as Unverified.`,
      )}</p>`;
    }
  }
  const warning = signedIn && model.error
    ? `<p role="alert">${t('部分数据未能更新，请刷新核实。', 'Some data could not be updated. Refresh to check again.')}</p>` : '';
  return `<div class="dashboard vault vault-account">
    <section class="panel funds va-session">
      <div class="va-identity">
        <div role="${failed ? 'alert' : 'status'}" aria-atomic="true">
          <h2>${title}</h2>
          <p>${description}</p>
        </div>
        <picture aria-hidden="true"><source type="image/avif" srcset="foil/mint.avif"><img alt="" src="foil/mint.webp" width="348" height="395"></picture>
      </div>
      ${buttons ? `<div class="va-controls">${buttons}</div>` : ''}
      <p class="va-note">${t('仅限查看。登录只验证钱包归属，无法支付或领取。', 'View only. Signing in verifies wallet ownership. Payments and claims are disabled.')}</p>
    </section>
    <section class="panel va-summary" aria-busy="${busy}">
      <h2>${t('账户概览', 'Account overview')}</h2>
      <dl>
        ${field(t('A9 余额', 'A9 balance'), signedIn ? amount(model.balanceRaw) : unknown)}
        ${field(t('GRAM 余额', 'GRAM balance'), signedIn ? amount(model.gramNano) : unknown)}
        ${field(t('冲关卡数量', 'Quest Cards'), cards)}
        ${field(claimableLabel, signedIn ? amount(model.claimableRaw) : unknown)}
        ${receivedRow}
      </dl>
      ${scopeNote}
      ${warning}
    </section>
  </div>`;
}
