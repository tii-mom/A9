import { a9Line, raw, scale } from '../js/money.js';
import { cardFace } from '../js/primitives.js';
import { reference } from './verification.js';
import { failureNotice } from './notices.js';
import {
  V15_GAS, buildA9FusionFeeTx, buildDualA9MarketTransferTx, canonicalTonAddress, parseTonAddress,
} from '../../../backend/src/vendor/v15-tx.js';

const market = '/api/market/listings';
const intents = '/api/cards/payment-intents';
const tiers = ['T1','T2','T3','T4','T5'];
const cardId = /^qc_[a-f0-9]{12}$/;
const listingId = /^qcl_[a-f0-9]{12}$/;
const intentId = /^qpi_[a-f0-9]{24}$/;
const now = () => Math.floor(Date.now() / 1000);
const amount = value => typeof value === 'string' && /^[1-9]\d{0,36}$/.test(value) && BigInt(value) < 1n << 120n;
const a9 = value => amount(value) ? a9Line(value) : ['—'];
const gas = count => raw(BigInt(V15_GAS.A9_JETTON_TRANSFER_NANO) * count) + ' GRAM';
const fee = (value, bps) => (BigInt(value) * BigInt(bps) / 10000n).toString();
const randomId = () => (crypto.getRandomValues(new BigUint64Array(1))[0] || 1n).toString();
const time = sec => new Date(sec * 1000).toLocaleString();

function check(ok, code = 'CARD_ORDER_MISMATCH') {
  if (!ok) throw Object.assign(Error(code), { code });
}

function address(value) {
  if (typeof value !== 'string' || !/^(?:0:[a-fA-F0-9]{64}|[A-Za-z0-9_+/-]{48})$/.test(value)) return null;
  try {
    const parsed = parseTonAddress(value);
    return parsed.workchain === 0 && !parsed.testOnly && parsed.hash.some(Boolean) ? canonicalTonAddress(value) : null;
  } catch { return null; }
}

function price(input) {
  if (!/^[1-9]\d{0,27}(?:\.\d{1,9})?$/.test(input)) return null;
  const [whole, fraction = ''] = input.split('.');
  const value = (BigInt(whole) * scale + BigInt(fraction.padEnd(9, '0'))).toString();
  return amount(value) ? value : null;
}

function validMemo(id, memo) {
  return listingId.test(id) && typeof memo === 'string' &&
    memo.startsWith('A9MKT:' + id + ':') && /^[a-f0-9]{8}$/.test(memo.slice(-8)) && memo.length === id.length + 15;
}

// D-08: market fees come from the server's `/api/config.questCards`, never
// from client literals. A fee pair is usable only when both values are
// positive integer basis points (<= 100%) and the discounted fee does not
// exceed the standard fee. The accepted values for one lock are exactly
// `marketFeeBps` or `marketDiscountFeeBps`; the bps themselves are unchanged.
export function marketFeeConfig(settings) {
  const feeBps = settings?.marketFeeBps;
  const discountFeeBps = settings?.marketDiscountFeeBps;
  const valid = value => Number.isInteger(value) && value > 0 && value <= 10000;
  if (!valid(feeBps) || !valid(discountFeeBps) || discountFeeBps > feeBps) return null;
  return {feeBps, discountFeeBps};
}

export function lockedPlan(original, response, wallet, settings) {
  const { listing, dualTransferPlan:plan, frontendCountdownSec, backendLockSec } = response;
  const seller = plan?.sellerTransfer;
  const team = plan?.teamFeeTransfer;
  const { feeBps, orderMemo:memo, lockUntil, askA9Raw:ask } = listing;
  const fees = marketFeeConfig(settings);
  check(listing.status === 'LOCKED' && listing.paymentSubmitted === false && !listing.reconcileStatus &&
    ['listingId','cardId','tier','askA9Raw','faceValueRaw'].every(field => original[field] === listing[field]) &&
    address(listing.buyerWalletAddress) === wallet && listing.buyerWalletKey === wallet &&
    address(listing.sellerWalletAddress) === original.sellerWalletKey && listing.sellerWalletKey === original.sellerWalletKey &&
    validMemo(listing.listingId, memo) && plan?.memo === memo && seller?.memo === memo && team?.memo === memo &&
    address(seller.to) === original.sellerWalletKey && address(team.to) === address(settings.teamWalletAddress) &&
    new Set([wallet,address(seller.to),address(team.to)]).size === 3 &&
    fees !== null && [fees.feeBps,fees.discountFeeBps].includes(feeBps) && Number.isInteger(feeBps) &&
    feeBps > 0 && feeBps <= fees.feeBps &&
    team.a9AmountRaw === fee(ask, feeBps) && listing.teamFeeA9Raw === team.a9AmountRaw &&
    seller.a9AmountRaw === (BigInt(ask) - BigInt(team.a9AmountRaw)).toString() &&
    listing.sellerNetA9Raw === seller.a9AmountRaw);
  check(Number.isSafeInteger(lockUntil) && backendLockSec === settings.marketLockSec &&
    frontendCountdownSec === settings.marketFrontendCountdownSec && Number.isSafeInteger(backendLockSec) &&
    Number.isSafeInteger(frontendCountdownSec) && frontendCountdownSec > 0 && frontendCountdownSec <= backendLockSec - 30 &&
    lockUntil <= now() + backendLockSec + 30);
  const deadline = lockUntil - backendLockSec + frontendCountdownSec;
  check(deadline > now(), 'SIGNING_INTENT_EXPIRED');
  return { seller, team, memo, deadline, lockUntil };
}

function node(tag, className, label) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (label != null) el.textContent = label;
  return el;
}
const note = label => node('p', 'muted', label);
function row(label, value, exact) {
  const el = node('div', 'bill-row');
  el.append(node('span', '', label), node('strong', '', value));
  if (exact) el.lastElementChild.title=exact;
  return el;
}
function panel(title, spec) {
  const el = node('section', 'panel tx-block');
  const head = node('div', 'between');
  head.append(node('h3', '', title));
  if (tiers.includes(spec?.tier) && amount(spec.faceValueRaw)) {
    const art = node('div');
    art.style.width = '58px';
    // cardFace uses a fixed tier list and converts the amount through BigInt.
    art.innerHTML = cardFace(spec.tier, spec.faceValueRaw);
    head.append(art);
  }
  el.append(head);
  return el;
}

export async function renderCards({ host, t, client, config, tab, view, wallet, canPay, present, onFusion }) {
  const root = node('div', 'tx-list');
  host.replaceChildren(root);
  const settings = config?.questCards || {};
  const team = address(settings.teamWalletAddress);
  const signedIn = Boolean(wallet && address(wallet) === wallet);
  const active = () => root.isConnected && host.contains(root);
  const fees = marketFeeConfig(settings);
  const enabled = key => active() && signedIn && canPay === true && config?.network === 'mainnet' &&
    config.protocolVersion === 'v17.5' && settings.enabled === true && settings[key] === true &&
    Boolean(team && team !== wallet && team === address(settings.teamWalletAddress)) &&
    (key !== 'marketEnabled' || fees !== null);
  const connected = () => check(signedIn && active(), 'WALLET_CHANGED');
  const allowed = key => check(enabled(key), 'CARD_PAYMENT_DISABLED');
  const readOnly = t('当前仅可查看，暂未开放新交易。','View only. New transactions are unavailable.');
  const retry = t('请先查看原订单的到账情况。','Check the original order for payment updates.');
  const login = t('请先登录钱包查看自己的卡片和订单。','Sign in to view your cards and orders.');
  const allowance = t('卡面额度仅用于冲关，不能当作余额提取。','Card limits apply to rounds only and cannot be withdrawn.');
  const networkFee = t('随交易附带，网络费另计','Attached, plus network fees');
  // Config and listings still carry legacy colour names. Tier is the stable identifier.
  const tierName = item => tiers.includes(item.tier) ? item.tier + t(' 冲关卡',' Pass Card') : t('冲关卡','Pass Card');
  function failure(error) {
    const shared = failureNotice(error, t);
    if (shared) return shared;
    switch (error?.code) {
      case 'CARD_ORDER_MISMATCH': return t('订单信息有变，已停止操作。请刷新后核对原单。','Order details changed. Refresh and check the original order.');
      case 'SIGNING_INTENT_EXPIRED': return t('付款时间已过，请核对原单。','Payment window closed. Check the original order.');
      case 'PARTIAL_PAYMENT_DETECTED': return t('仅核实到部分款项。请保留订单，等待处理，勿补付。','Partial payment found. Keep the order and wait for review. Do not pay again.');
      case 'WALLET_CHANGED': return login;
      case 'CARD_PAYMENT_DISABLED': return readOnly;
      case 'LISTING_UNAVAILABLE': return t('这张卡已被锁定或下架，请刷新列表。','Listing unavailable. Refresh the list.');
      default: return t('暂时无法确认结果，请稍后查看记录。','Result pending. Check your records shortly.');
    }
  }

  function button(label, action, primary = false) {
    const el = node('button', 'btn' + (primary ? ' primary wide' : ''), label);
    el.type = 'button';
    const status = note('');
    status.setAttribute('role','status');
    el.addEventListener('click', async () => {
      if (!active() || el.disabled || !root.contains(el)) return;
      el.disabled = true;
      status.remove();
      try {
        await action(el);
      } catch (error) {
        status.textContent = failure(error);
        el.after(status);
      } finally { el.disabled = false; }
    });
    return el;
  }

  async function load(parent, fetchAndRender) {
    const area = node('div', 'tx-list');
    parent.append(area);
    async function run() {
      area.replaceChildren(node('p','muted loading-sheen',t('读取中…','Loading…')));
      try {
        const items = await fetchAndRender();
        if (active()) area.replaceChildren(...items);
      } catch {
        area.replaceChildren(note(t('暂时无法读取，请稍后重试。','Could not load. Try again shortly.')),
          button(t('重试','Retry'), run));
      }
    }
    await run();
  }

  // Preparing a payment is single-use. A wallet return only starts a server-side check.
  function review({ title, rows, gate, total, prepare, confirm }) {
    allowed(gate);
    let used = false;
    let refId;
    return present({
      title, rows,
      async prepare() {
        allowed(gate);
        check(!used,'PAYMENT_NOT_PREPARABLE');
        used = true;
        const user = await client.get('/api/user/' + encodeURIComponent(wallet));
        allowed(gate);
        check(user?.privateDataVisible === true && address(user.walletAddress) === wallet &&
          user.balanceAvailable === true && address(user.jettonWallet) && address(user.jettonWallet) !== wallet &&
          typeof user.a9BalanceRaw === 'string' && /^(0|[1-9]\d{0,36})$/.test(user.a9BalanceRaw), 'SIGNING_STATE_UNAVAILABLE');
        check(BigInt(user.a9BalanceRaw) >= BigInt(total), 'INSUFFICIENT_A9');
        const queryId = randomId();
        const result = await prepare({ userJettonWallet:user.jettonWallet, userAddress:wallet, network:'mainnet', queryId:BigInt(queryId) });
        allowed(gate);
        refId = result.refId;
        return { ...result, queryId };
      },
      after() {
        connected();
        check(refId);
        return confirm(refId);
      },
    });
  }

  async function confirmMarket(id, memo, paymentSubmitted) {
    connected();
    check(validMemo(id,memo));
    const res = await client.post(market + '/' + id + '/confirm', { walletAddress:wallet, memo, paymentSubmitted });
    const matched = res?.listing;
    check(matched?.status === 'FILLED' && matched.listingId === id && matched.orderMemo === memo &&
      address(matched.buyerWalletAddress) === wallet, 'ONCHAIN_TX_PENDING');
    return t('两笔收款已核实，卡片已成交。','Both payments verified. Trade completed.');
  }

  async function confirmCard(id, kind, tier) {
    connected();
    check(intentId.test(id));
    const res = await client.post(intents + '/' + id + '/confirm', { walletAddress:wallet });
    const card = kind === 'FUSE' ? res?.outputCard : res?.card;
    check(cardId.test(card?.cardId) && card.tier === (kind === 'FUSE' ? tiers[tiers.indexOf(tier)+1] : tier),
      'ONCHAIN_TX_PENDING');
    if (kind==='FUSE' && active() && card.ownerWalletKey===wallet && card.status==='OWNED') onFusion?.(card);
    return t('已核验并发卡 ','Verified and issued ') + card.tier + ' · ' + card.cardId;
  }

  function cardReview({ title, tier, total, ids, bound }) {
    const kind = ids ? 'FUSE' : 'OFFICIAL_CAP';
    const output = ids ? settings.fusionRecipes[tier].toTier : tier;
    return review({
      title, total, gate:ids ? 'fuseEnabled' : 'officialCapEnabled',
      rows: [
        ...(ids ? [[t('将消耗的卡片','Cards to consume'), ids.join(' · ')]] : []),
        [t('获得','Receive'),output + (bound ? t(' · 绑定，不可交易',' · Bound, non-tradable') : t(' · 可交易',' · Tradable'))],
        [ids ? t('合成费','Fusion fee') : t('购卡总额','Card price'), ...a9(total)],
        [t('团队收款地址','Team wallet'), settings.teamWalletAddress,null,'wallet'],
        [networkFee,gas(1n)],
      ],
      async prepare(shared) {
        const order = await client.post(intents, { walletAddress:wallet, kind, tier, ...(ids ? { cardIds:ids } : {}) });
        const id = order?.intentId;
        check(intentId.test(id) && order.kind === kind && order.tier === tier && order.amountRaw === total &&
          order.requiredCount === (ids?.length ?? 1) && order.recipeVersion === 'v3' && address(order.recipient) === team &&
          order.memo === (ids ? 'fuse:' : 'cap:') + tier + ':' + BigInt('0x' + id.slice(4)) &&
          Number.isSafeInteger(order.expiresAt) && order.expiresAt > now()+30 && order.expiresAt <= now()+330);
        return {
          action:ids ? 'card_fuse' : 'official_cap', refId:id,
          transaction:buildA9FusionFeeTx({ ...shared, teamWallet:order.recipient, fusionFeeA9Raw:total,
            memo:order.memo, expiresAt:order.expiresAt }),
        };
      },
      confirm:id => confirmCard(id, kind, tier),
    });
  }

  function purchase(item) {
    const card = panel(tierName(item), item);
    card.append(row(t('标价','Price'),...a9(item.askA9Raw)),row(t('卡片','Card'),item.cardId));
    const seller = address(item.sellerWalletAddress);
    if (seller === wallet) {
      card.append(note(t('自己的挂单，可在订单中改价或撤单。','Your listing. Edit or cancel it in Orders.')));
    } else if (enabled('marketEnabled') && seller && seller === item.sellerWalletKey && seller !== team &&
        listingId.test(item.listingId) && cardId.test(item.cardId) && tiers.includes(item.tier) &&
        item.status === 'OPEN' && amount(item.askA9Raw) && BigInt(item.askA9Raw) >= scale &&
        amount(item.faceValueRaw) && item.faceValueRaw === settings.tiers?.[item.tier]?.faceValueRaw) {
      let key;
      card.append(button(t('锁定并核对','Reserve and review'), async el => {
        allowed('marketEnabled');
        key ||= crypto.randomUUID();
        const path = market + '/' + item.listingId;
        const result = await client.post(path + '/lock', { walletAddress:wallet },key);
        const { seller, team, memo, deadline, lockUntil } = lockedPlan(item,result,wallet,settings);
        const { to:sellerAddress, a9AmountRaw:sellerA9Raw } = seller;
        const { to:teamWallet, a9AmountRaw:teamFeeA9Raw } = team;
        el.replaceWith(note(t('已锁单，可在订单中查看。','Reserved. Check Orders for updates.')));
        return review({
          title:t('核对两笔转账','Review both transfers'), total:item.askA9Raw, gate:'marketEnabled',
          rows:[
            [t('卡片','Card'),item.tier + ' · ' + item.cardId],
            [t('订单备注','Order memo'),memo],
            [t('卖家实收','Seller receives'),...a9(sellerA9Raw)],
            [t('卖家地址','Seller wallet'),sellerAddress,null,'wallet'],
            [t('市场服务费','Market fee'),...a9(teamFeeA9Raw)],
            [t('团队收款地址','Team wallet'),teamWallet,null,'wallet'],
            [t('合计','Total'),...a9(item.askA9Raw)], [networkFee,gas(2n)],
            [t('请在此时间前确认','Confirm by'), time(deadline)],
            [t('若只到账一笔','If only one transfer arrives'),retry],
          ],
          async prepare(shared) {
            check(now() < deadline,'SIGNING_INTENT_EXPIRED');
            const res = await client.post(path + '/payment-prepare',{ walletAddress:wallet,memo });
            check(res?.prepared === true && res.listingId === item.listingId && res.expiresAt === lockUntil);
            check(now() < deadline,'SIGNING_INTENT_EXPIRED');
            return { action:'card_market', refId:item.listingId, transaction:buildDualA9MarketTransferTx({
              ...shared,sellerAddress,sellerA9Raw,teamWallet,teamFeeA9Raw,memo,expiresAt:lockUntil,
            }) };
          },
          confirm:id => confirmMarket(id,memo,true),
        });
      },true));
    }
    return card;
  }

  function official(tier) {
    const spec = settings.tiers?.[tier];
    const total = spec?.officialCapPriceRaw;
    if (spec?.tier !== tier || !amount(total) || !amount(spec.faceValueRaw)) return;
    const title = t('官方购卡','Official card') + ' · ' + tier;
    const card = panel(title,spec);
    card.append(row(t('封顶价','Cap price'),...a9(total)),note(t('绑定卡，不可交易。','Bound card. Non-tradable.')));
    if (enabled('officialCapEnabled')) {
      card.append(button(t('核对购卡','Review purchase'),()=>cardReview({ title,tier,total,bound:true }),true));
    } else card.append(note(readOnly));
    root.append(card);
  }

  function priceEditor(block, item, current = null) {
    const form = node('div','tx-actions');
    const input = node('input');
    input.inputMode = 'decimal';
    input.dataset.draft = 'price:'+item.cardId+':'+(current || 'new');
    input.placeholder = t('标价，至少 1 A9','Price, minimum 1 A9');
    input.setAttribute('aria-label',input.placeholder);
    const info = node('div');
    input.addEventListener('input',()=>info.replaceChildren());
    const preview = button(current ? t('改价','Edit price') : t('预览寄售','Preview listing'),()=>{
      const value = price(input.value);
      if (!value) {
        info.replaceChildren(note(t('请输入至少 1 A9 的金额，最多 9 位小数。','Enter at least 1 A9 with up to 9 decimal places.')));
        return;
      }
      const cost = fee(value,settings.marketFeeBps);
      const id = crypto.randomUUID();
      const submit = button(current ? t('确认改价','Confirm new price') : t('确认寄售','Confirm listing'),async()=>{
        allowed('marketEnabled');
        check(price(input.value) === value);
        preview.disabled = input.disabled = true;
        try {
          const order = current ? await client.patch(market + '/' + current, {askA9Raw:value})
            : await client.post(market, {walletAddress:wallet,cardId:item.cardId,askA9Raw:value},id);
          check(order?.status === 'OPEN' && order.cardId === item.cardId && order.askA9Raw === value &&
            listingId.test(order.listingId) && (!current || current === order.listingId) && order.sellerWalletKey === wallet);
          block.replaceChildren(row(t('已上架','Listed'),...a9(value)),row(t('订单','Order'),order.listingId));
        } finally { preview.disabled = input.disabled = false; }
      },true);
      info.replaceChildren(row(t('标价','Price'),...a9(value)),row(t('预计市场费','Est. fee'),...a9(cost)),
        row(t('预计实收','Est. proceeds'),...a9((BigInt(value)-BigInt(cost)).toString())),
        note(t('折扣以买家锁单时为准。','Discounts apply at reservation.')),submit);
    });
    form.append(input,preview);
    block.append(form,info);
  }

  function order(item) {
    const id = item.listingId;
    const seller = item.role === 'seller';
    const state = {
      OPEN:t('在售','Listed'), LOCKED:t('已锁单','Reserved'), FILLED:t('已成交','Filled'), CANCELLED:t('已撤单','Cancelled'),
    }[item.status] || t('待核对','Under review');
    const block = panel((seller ? t('卖出','Sell') : t('买入','Buy')) + ' · ' + item.tier + ' · ' + state,item);
    block.append(row(t('订单','Order'),id),row(t('标价','Price'),...a9(item.askA9Raw)));
    if (!listingId.test(id)) return block;
    if (item.status === 'FILLED') {
      if (item.buyTxHash) block.append(row(t('卖家收款记录','Seller receipt'),item.buyTxHash));
      if (item.feeTxHash) block.append(row(t('市场费收款记录','Fee receipt'),item.feeTxHash));
    } else if (item.status === 'OPEN' && seller && item.sellerWalletKey === wallet) {
      if (enabled('marketEnabled')) priceEditor(block,item,id);
      block.append(button(t('撤单','Cancel listing'),async()=>{
        connected();
        const res = await client.post(market + '/' + id + '/cancel',{});
        check(res?.listingId === id && res.status === 'CANCELLED');
        block.replaceChildren(row(t('已撤单','Cancelled'),id));
      }));
    } else if (item.status === 'LOCKED') {
      if (item.lockUntil) block.append(row(t('锁单截止','Lock expires'),time(item.lockUntil)));
      if (item.reconcileStatus === 'PARTIAL_PAYMENT') block.append(note(failure({code:'PARTIAL_PAYMENT_DETECTED'})));
      else if (item.reconcileStatus === 'REFUND_REVIEW') block.append(note(t('退款审核中，请勿重复付款。','Refund under review. Do not pay again.')));
      else if (!seller) block.append(note(retry));
      if (item.role === 'buyer' && item.buyerWalletKey === wallet && validMemo(id,item.orderMemo)) {
        block.append(button(t('核验原单','Check original order'),async el=>{
          el.replaceWith(note(await confirmMarket(id,item.orderMemo,false)));
        }));
      }
    }
    return block;
  }

  function pending(item) {
    const {kind,tier,intentId:id} = item;
    const block = panel((kind === 'FUSE' ? t('合成','Fusion') : t('官方购卡','Official card')) + ' · ' + tier);
    block.insertAdjacentHTML('beforeend',reference(t,t('付款单','Payment order'),'intent',id));
    block.append(row(t('金额','Amount'),...a9(item.amountRaw)));
    if (item.status === 'REVIEW') block.append(note(t('等待人工审核。','Awaiting manual review.')));
    block.append(note(retry));
    if (intentId.test(id) && tiers.includes(tier) && ['FUSE','OFFICIAL_CAP'].includes(kind)) {
      block.append(button(t('核验发卡','Check card delivery'),async el=>{
        el.replaceWith(note(await confirmCard(id,kind,tier)));
      }));
    }
    return block;
  }

  function pages(parent,path,draw,empty,cursor) {
    return load(parent,async()=>{
      const result = await client.get(path + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
      const items = result.items.map(draw);
      if (!items.length) items.push(note(empty));
      if (result.nextCursor && result.nextCursor !== cursor) {
        items.push(button(t('加载更多','Load more'),async el=>{
          el.remove();
          await pages(parent,path,draw,empty,result.nextCursor);
        }));
      }
      return items;
    });
  }

  function fusion(cards) {
    const blocks = [];
    for (const tier of tiers.slice(0,4)) {
      const recipe = settings.fusionRecipes?.[tier];
      if (recipe?.fromTier !== tier || recipe.toTier !== tiers[tiers.indexOf(tier)+1] ||
        recipe.recipeVersion !== 'v3' || recipe.requiredCount !== 10 || !amount(recipe.feeA9Raw)) continue;
      const {toTier,requiredCount,feeA9Raw:total} = recipe;
      for (const bound of tier === 'T1' ? [false,true] : [false]) {
        const group = cards.filter(c=>c.tier === tier && c.fusable === true && c.tradable === !bound &&
          (!bound || c.sourceKind === 'NEWBIE_FREE'));
        const title = tier + ' × ' + requiredCount + ' → ' + toTier + (bound ? t(' · 新人绑定',' · Newbie bound') : t(' · 可交易',' · Tradable'));
        const block = panel(title,settings.tiers?.[toTier]);
        block.append(row(t('合成费','Fusion fee'),...a9(total)),row(t('可使用','Available'),group.length + ' / ' + requiredCount));
        blocks.push(block);
        if (!enabled('fuseEnabled') || group.length < requiredCount) continue;
        const details = node('details');
        const summary = node('summary');
        const boxes = [];
        const selected = ()=>boxes.filter(el=>el.checked).map(el=>el.value);
        const submit = button(t('核对合成','Review fusion'),()=>{
          const ids = selected();
          check(ids.length === requiredCount && new Set(ids).size === requiredCount);
          return cardReview({ title,tier,total,ids,bound });
        },true);
        function update() {
          const count = selected().length;
          summary.textContent = t('选择卡片','Select cards') + ' · ' + count + ' / ' + requiredCount;
          submit.disabled = count !== requiredCount;
          for (const box of boxes) box.disabled = !box.checked && count === requiredCount;
        }
        details.append(summary);
        for (const card of group) {
          const label = node('label','bill-row', card.cardId);
          const box = node('input');
          box.type = 'checkbox';
          box.value = card.cardId;
          box.addEventListener('change',update);
          label.append(box);
          details.append(label);
          boxes.push(box);
        }
        block.append(button(t('选择前 10 张','Select first 10'),()=>{
          boxes.forEach((box,i)=>{ box.checked = i < requiredCount; });
          update();
        }),details,submit);
        update();
      }
    }
    return blocks.length ? blocks : [note(readOnly)];
  }

  if (tab==='fusion') root.append(node('p','fusion-hint',t('每轮最多带 3 张卡 · 合成后单卡额度翻 10 倍','Up to 3 cards per round · Fuse for 10× the limit per card')));
  if (!signedIn) { root.append(note(login)); return; }
  if (tab === 'trade' && view === 'orders') {
    const sales = panel(t('市场订单','Market orders'));
    const paid = panel(t('待核验的合成与官方购卡','Pending fusion and official cards'));
    root.append(sales,paid);
    await Promise.all([
      pages(sales,'/api/market/orders/mine',order,t('暂无市场订单。','No market orders.')),
      pages(paid,intents,pending,t('暂无待核验的付款单。','No pending payments.')),
    ]);
    return;
  }
  root.append(note(allowance));
  if (tab === 'trade' && view === 'buy') {
    if (!enabled('marketEnabled')) root.append(note(readOnly));
    const offers = panel(t('在售冲关卡','Pass cards for sale'));
    root.append(offers);
    official('T4');
    official('T5');
    await pages(offers,market,purchase,t('暂无挂单。','No listings.'));
    return;
  }
  if (tab !== 'fusion' && (tab !== 'trade' || view !== 'sell')) return;
  if (!enabled(tab === 'fusion' ? 'fuseEnabled' : 'marketEnabled')) root.append(note(readOnly));
  await load(root,async()=>{
    const res = await client.get('/api/cards/mine');
    const cards = res.cards.filter(c=>c.status === 'OWNED' && tiers.includes(c.tier) && cardId.test(c.cardId) &&
      (!c.ownerWalletKey || c.ownerWalletKey === wallet));
    if (tab === 'fusion') return fusion(cards);
    const sale = cards.filter(c=>c.tradable === true).map(c=>{
      const block = panel(tierName(c),c);
      block.append(row(t('卡片','Card'),c.cardId));
      if (enabled('marketEnabled')) priceEditor(block,c);
      return block;
    });
    return sale.length ? sale : [note(t('暂无可寄售的卡片。','No tradable cards available.'))];
  });
}
