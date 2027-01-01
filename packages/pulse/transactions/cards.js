import {checkoutAvailable} from './checkout.js';
import {tradeInventory,tradeGroups,starterTerms} from './trade-inventory.js';
import * as accountUI from './account-ui.js';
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
const fee = (value, bps) => (BigInt(value) * BigInt(bps) / 10000n).toString();
const randomId = () => (crypto.getRandomValues(new BigUint64Array(1))[0] || 1n).toString();
// Keep the device time zone. The UI language, not the browser locale, selects the format.
function time(sec,t) {
  const date=new Date(sec*1000);
  if(!Number.isFinite(date.getTime()))return '—';
  if(t('zh','en')==='en')return date.toLocaleString('en-US');
  const two=n=>String(n).padStart(2,'0');
  return [date.getFullYear(),two(date.getMonth()+1),two(date.getDate())].join('-')+' '+
    [date.getHours(),date.getMinutes(),date.getSeconds()].map(two).join(':');
}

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

// Some keyboards resize only the visual viewport. Never retain a card or
// account in the listener, including when its focused field is unmounted.
function keepPriceVisible() {
  const field=document.activeElement;
  const viewport=window.visualViewport;
  if (!field?.matches('.set-price input')) {
    (viewport||window).removeEventListener('resize',keepPriceVisible);
    return;
  }
  const box=field.getBoundingClientRect(),dialog=field.closest('dialog');
  const nav=document.querySelector('#header nav');
  const end=!dialog && nav && getComputedStyle(nav).position==='fixed' ? nav.getBoundingClientRect().top : innerHeight;
  const top=(viewport?.offsetTop||0)+12;
  const bottom=Math.min(end,viewport?viewport.offsetTop+viewport.height:innerHeight)-12;
  if (box.bottom>bottom || box.top<top)
    (dialog||window).scrollBy({top:(box.top+box.bottom-top-bottom)/2,behavior:'instant'});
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

// Offscreen T4 and T5 listings share one large print. Keep their price,
// actions and fixed-size frames in the grid. Watch the artwork, not its
// index: sorting, paging and desktop column counts change which row is near.
// The observer holds no account data or event handlers on window.
function watchPrints(grid) {
  if (!window.IntersectionObserver) return;
  // Short windows use a tighter listing grid. Limit the look-ahead to
  // roughly one row in each layout so the next tier stays off the wire.
  const rootMargin=window.matchMedia('(max-height:710px)').matches?'192px 0px':'280px 0px';
  const near=new IntersectionObserver(entries=>{
    if (entries.some(entry=>entry.isIntersecting)) {
      grid.removeAttribute('data-wait-print');
      near.disconnect();
    }
  },{rootMargin});
  grid.setAttribute('data-wait-print','');
  return near;
}

// The standalone entry supplies its own UI. The Mini loader passes the one it already has.
export const renderCards = ctx => renderCardsView(ctx,accountUI,{tradeInventory,tradeGroups,starterTerms,checkoutAvailable});
export async function renderCardsView({ host, t, client, config, tab, view, wallet, canPay, present, onFusion, onChange, tier:filter, group, surface, current:isCurrent }, ui, trade) {
  const {tradeInventory,tradeGroups,starterTerms,checkoutAvailable}=trade;
  const {raw,a9Line,scale,element,billRow,workbench,note,cardFace,icon,
    transactionList,reference,foldedReference,bindReferenceIcons,failureNotice}=ui;
  // A tooltip cannot be opened reliably on touch screens. Keep compact numbers
  // on the shelf, but show every decimal in quotes, reviews and receipts.
  const a9 = value => amount(value) || value==='0' ? [raw(value)+' A9',a9Line(value)[1]] : ['—'];
  const gas = count => raw(BigInt(V15_GAS.A9_JETTON_TRANSFER_NANO) * count) + ' GRAM';
  function price(input) {
    if (!/^[1-9]\d{0,27}(?:\.\d{1,9})?$/.test(input)) return null;
    const [whole, fraction = ''] = input.split('.');
    const value = (BigInt(whole) * scale + BigInt(fraction.padEnd(9, '0'))).toString();
    return amount(value) ? value : null;
  }

  const node = (tag, css, text) => element(tag, css || null, text);
  const row = (label, value, exact) => billRow(label, value, exact,
    typeof value==='string' && value.length<=18 && value.endsWith(' A9') ? 'trade-amount' : null);
  function panel(title, spec, badge) {
    const el = node('section', badge ? 'panel tx-block trade-order' : 'panel tx-block');
    const head = badge ? el : node('div', 'between');
    const heading = node('h3', '', title);
    if (badge) heading.append(' ',badge);
    head.append(heading);
    if (tiers.includes(spec?.tier) && amount(spec.faceValueRaw)) {
      // cardFace uses a fixed tier list and converts the amount through BigInt.
      head.insertAdjacentHTML('beforeend',cardFace(spec.tier, spec.faceValueRaw));
    }
    if (!badge) el.append(head);
    return el;
  }
  const {root,active,button} = transactionList(host,'tx-list exchange',failure);
  const settings = config?.questCards || {};
  const team = address(settings.teamWalletAddress);
  const signedIn = Boolean(wallet && address(wallet) === wallet);
  const fees = marketFeeConfig(settings);
  const enabled = key => active() && signedIn && canPay === true && config?.network === 'mainnet' &&
    config.protocolVersion === 'v17.5' && settings.enabled === true && settings[key] === true &&
    Boolean(team && team !== wallet && team === address(settings.teamWalletAddress)) &&
    (key !== 'marketEnabled' || fees !== null);
  const connected = () => check(signedIn && active(), 'WALLET_CHANGED');
  const allowed = key => check(enabled(key), 'CARD_PAYMENT_DISABLED');
  const readOnly = t('仅可查看，新交易暂停。','View only. Trading paused.');
  const retry = t('请先查原单是否到账。','Check the original order for receipt first.');
  const login = t('登录钱包查看卡片和订单。','Sign in to see cards and orders.');
  const allowance = t('卡面额度仅限冲关，不能提现。','Card limits are for quests only. No withdrawals.');
  const networkFee = t('随交易附带，另付网络费','Attached, plus network fees');
  // Config and listings still carry legacy colour names. Tier is the stable identifier.
  const tierName = item => tiers.includes(item.tier) ? item.tier + t(' 冲关卡',' Pass Card') : t('冲关卡','Pass Card');
  const starterRule = failureNotice({code:'STARTER_MINIMUM'},t)+' '+t('买家还需能支付卡价。','The buyer must also afford the price.');
  function failure(error) {
    const shared = failureNotice(error, t);
    if (shared) return shared;
    switch (error?.code) {
      case 'INSUFFICIENT_A9': return t('可用余额不足以支付卡价。','Not enough available A9 to buy this card.');
      case 'SALE_RECHECK': return t('未能核实卡片和费用，本次未提交。请稍后再试。','Card or fee check unavailable. Nothing submitted. Please retry later.');
      case 'CARD_CHANGED': return t('卡片已变更或暂时无法核实，请刷新并重新选择。','Card changed or unavailable. Refresh and choose again.');
      case 'CARD_ORDER_MISMATCH': return t('订单有变，操作已停止。刷新核对原单。','Order changed. Action stopped. Refresh and review the order.');
      case 'SIGNING_INTENT_EXPIRED': return t('付款时间已过，请核对原订单。','Payment window closed. Check the original order.');
      case 'PARTIAL_PAYMENT_DETECTED': return t('仅收到部分款项。保留原单待处理，请勿补付。','Partial payment. Keep the order for review. Do not pay again.');
      case 'WALLET_CHANGED': return login;
      case 'CARD_PAYMENT_DISABLED': return readOnly;
      case 'LISTING_LOCKED':
      case 'LISTING_NOT_FOUND':
      case 'LISTING_UNAVAILABLE': return t('挂单已锁定或下架，请刷新列表。','Listing reserved or removed. Refresh the list.');
      case 'PAID_INTENT_UNRESOLVED':
      case 'ONCHAIN_TX_PENDING': return t('到账待核对。请稍后查原单，勿重复付款。','Receipt pending. Check this order later. Do not pay again.');
      case 'PAYMENT_EXPIRED': return t('付款单已关闭，请在金库核对卡片。','Order closed. Check your cards in the vault.');
      default: return t('暂时无法确认结果，请稍后查看记录。','Result pending. Check your records shortly.');
    }
  }

  async function load(parent, fetchAndRender) {
    const area = node('div', 'tx-list');
    parent.append(area);
    async function run() {
      area.replaceChildren(node('p','muted loading-sheen',t('读取中…','Loading…')));
      try {
        const items = await fetchAndRender();
        if (active()) area.replaceChildren(...items);
      } catch (error) {
        area.replaceChildren(note(failureNotice(error,t) || t('暂时无法读取，请稍后重试。','Could not load. Try again shortly.')),
          button(t('重试','Retry'), run));
      }
    }
    await run();
  }

  // Preparing a payment is single-use. A wallet return only starts a server-side check.
  function review({ title, rows, gate, total, prepare, confirm, orderMemo }) {
    allowed(gate);
    let used = false;
    let refId;
    return present({
      title, rows, orderMemo,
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
        if(gate==='fuseEnabled' && user.gramBalanceAvailable===true && /^\d+$/.test(user.gramNano))
          check(BigInt(user.gramNano)>BigInt(V15_GAS.A9_JETTON_TRANSFER_NANO),'INSUFFICIENT_GRAM');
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

  async function confirmMarket(id, memo, paymentSubmitted, original) {
    connected();
    check(validMemo(id,memo));
    const res = await client.post(market + '/' + id + '/confirm', { walletAddress:wallet, memo, paymentSubmitted });
    const matched = res?.listing;
    check(matched?.status === 'FILLED' && matched.listingId === id && matched.orderMemo === memo &&
      address(matched.buyerWalletAddress) === wallet, 'ONCHAIN_TX_PENDING');
    connected();
    if (original) {
      Object.assign(original,{status:'FILLED',buyTxHash:matched.buyTxHash,feeTxHash:matched.feeTxHash});
      original.updatedAt=matched.updatedAt;
    }
    onChange?.(memo);
    return t('两笔收款已核实，卡片已成交。','Both payments verified. Trade completed.');
  }

  async function confirmCard(id, kind, tier) {
    connected();
    check(intentId.test(id));
    const res = await client.post(intents + '/' + id + '/confirm', { walletAddress:wallet });
    const card = kind === 'FUSE' ? res?.outputCard : res?.card;
    connected();
    check(cardId.test(card?.cardId) && card.tier === (kind === 'FUSE' ? tiers[tiers.indexOf(tier)+1] : tier) &&
      (res.alreadyCompleted===true || card.ownerWalletKey===wallet && card.status==='OWNED'),
      'ONCHAIN_TX_PENDING');
    onChange?.();
    if (kind==='FUSE' && card.ownerWalletKey===wallet && card.status==='OWNED') onFusion?.(card);
    return t('已确认并发卡 ','Verified and issued ') + card.tier;
  }

  function cardReview({ title, tier, total, ids, bound, trigger }) {
    const kind = ids ? 'FUSE' : 'OFFICIAL_CAP';
    const output = ids ? settings.fusionRecipes[tier].toTier : tier;
    return review({
      title:ids ? tier+' × '+ids.length+' → '+output+' × 1' : title, total, gate:ids ? 'fuseEnabled' : 'officialCapEnabled',
      rows: [
        ...(ids ? [[t('将消耗的卡片','Cards to consume'), tier+' × '+ids.length,null,'card-list',ids.slice()]] : []),
        [t('获得','Receive'),output + (ids?' × 1':'') + (bound ? t(' · 绑定，不可交易',' · Bound, non-tradable') : t(' · 可交易',' · Tradable'))],
        [ids ? t('合成费','Fusion fee') : t('购卡总额','Card price'), ...a9(total)],
        [t('团队收款地址','Team wallet'), settings.teamWalletAddress,null,'wallet'],
        [networkFee,gas(1n)],
        ...(ids ? [
          [t('卡片由 A9 记账，合成费在链上转给团队。转账附带的 GRAM 若有剩余，可能退回。余额不足请先补足所缺币种。',
            'A9 records the cards. The fee goes to the team on-chain. Unused GRAM from the transfer may return. If short, top up A9 or GRAM first.'),null,null,'hint'],
        ] : []),
      ],
      async prepare(shared) {
        // Once a request may have reached the server, re-read before any new selection.
        const orders=node('a','btn',t('查看订单','View orders'));
        orders.href='#/market/history';
        trigger.replaceWith(orders);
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

  function details(block,label,kind,value,render=reference) {
    const refs=node('details','refs');
    refs.append(node('summary','',label));
    refs.insertAdjacentHTML('beforeend',render(t,kind==='order'?t('订单号','Order ID'):label,kind,value));
    block.append(refs);
    return refs;
  }
  // One clock for the current view. A filter swap drops the old rows
  // immediately instead of holding every detached subtree until the next tick.
  let timer;
  function tick() {
    timer=undefined;
    if (active()) for (const clock of root.querySelectorAll('.clock:not(.expired)')) updateClock(clock);
  }
  function updateClock(clock) {
    const diff=Math.max(0,clock.dataset.end-now());
    clock.textContent=diff?t('剩余 ','Time left ')+Math.floor(diff/60)+':'+String(diff%60).padStart(2,'0'):
      t('已到期 · 核对原订单','Expired · Check original order');
    if (!diff) clock.classList.add('expired');
    else timer ??= setTimeout(tick,1000);
  }
  function countdown(block,end) {
    if(!Number.isSafeInteger(end))return;
    const clock=node('b','clock');
    clock.dataset.end=end;
    block.append(clock);
    updateClock(clock);
  }
  const art=item=>{
    const image=node('div','small-face');
    image.innerHTML=cardFace(item.tier,item.faceValueRaw);
    return image;
  };
  function stack(face,count) {
    face.classList.toggle('card-stack',count>1);
    face.classList.toggle('third-layer',count>2);
  }
  function manage(block,item,changed) {
    const controls=node('div','manage');
    if(enabled('marketEnabled')) controls.append(button(t('改价','Edit price'),()=>{
      const sheet=workbench(root,t,tierName(item));
      if (item.starter) sheet.append(note(starterRule));
      else if (item.tier==='T1') sheet.append(note(t('若为新人卡，改价前可用净余额须至少 100 A9。','Repricing a starter card requires at least 100 A9 in net available funds.')));
      priceEditor(sheet,item,item.listingId,changed);
    }));
    controls.append(button(t('撤单','Cancel listing'),()=>{
      const sheet=workbench(root,t,t('确认撤单','Cancel this listing?'));
      sheet.append(row(item.tier,...a9(item.askA9Raw)));
      details(sheet,t('卡号明细','Card ID'),'id',item.cardId);
      sheet.append(button(t('确认撤单','Confirm cancellation'),async()=>{
        connected();
        check(item.sellerWalletKey===wallet && item.status==='OPEN' && listingId.test(item.listingId));
        const res=await client.post(market+'/'+item.listingId+'/cancel',{});
        check(res?.listingId===item.listingId && res.status==='CANCELLED');
        if(!active()) return;
        sheet.closest('dialog')?.close();
        block.replaceChildren(note(t('已撤单','Cancelled')));
        item.status='CANCELLED';
        onChange?.();
      },true));
    }));
    block.append(controls);
  }

  const position=(item,i)=>item.tier+' · '+t('序 ','No. ')+(i+1);

  function quote(sheet,item) {
    const summary=node('div','purchase-summary');
    summary.append(art(item),row(item.tier+t(' 卡面额度',' face value'),...a9(item.faceValueRaw)),
      row(t('标价','Price'),...a9(item.askA9Raw)));
    sheet.append(summary,note(allowance));
    if (item.starter) {
      sheet.append(note(starterRule));
      if(settings.maxNewbieSlotsPerRound===1)
        sheet.append(note(t('每轮限用 1 张新人卡，转手后仍适用。','Only one starter card per round, even after resale.')));
    }
    details(sheet,t('卡号明细','Card ID'),'id',item.cardId);
  }

  function purchase(item,index,changed) {
    const card=node('article','listing panel');
    const head=node('div','between');
    const serial=Number.isSafeInteger(item.serialNo) && item.serialNo>0;
    const number=node('b','',item.starter?t('新人 T1','Starter T1'):serial?item.tier+' · #'+item.serialNo:position(item,index));
    const id=button('',()=>quote(workbench(root,t,tierName(item)),item));
    id.className='listing-info';
    id.innerHTML=icon('help',16);
    id.setAttribute('aria-label',item.tier+t(' 卡片详情',' card details'));
    id.setAttribute('aria-haspopup','dialog');
    head.append(number,id);
    const face=node('div','listing-face');
    const pct=BigInt(item.askA9Raw)*10000n/BigInt(item.faceValueRaw);
    const desc=node('span','');
    const [value,exact]=a9(item.faceValueRaw);
    const limit=node('small','',value);
    limit.title=exact;
    const badge=node('b','ratio',(pct?raw(pct,2):'<0.01')+t('% 面额','% of face'));
    desc.append(badge,limit);
    face.append(art(item),desc);
    const [priceText,precise]=a9Line(item.askA9Raw);
    const ask=node('strong','ask',priceText);
    ask.title=precise;
    card.append(head,face,ask);
    const seller=address(item.sellerWalletAddress);
    if (seller===wallet && seller===item.sellerWalletKey) {
      manage(card,item,changed);
    } else if (enabled('marketEnabled') && seller && seller === item.sellerWalletKey && seller !== team &&
        listingId.test(item.listingId) && cardId.test(item.cardId) && tiers.includes(item.tier) &&
        item.status === 'OPEN' && amount(item.askA9Raw) && BigInt(item.askA9Raw) >= scale &&
        amount(item.faceValueRaw) && item.faceValueRaw === settings.tiers?.[item.tier]?.faceValueRaw) {
      let key;
      card.append(button(t('购买','Buy'),buy=>{
        const sheet=workbench(root,t,t('确认购买','Confirm purchase'));
        quote(sheet,item);
        sheet.append(button(t('锁定并核对','Reserve and review'),async el=>{
        allowed('marketEnabled');
        check(item.status==='OPEN' && !buy.disabled,'LISTING_UNAVAILABLE');
        key ||= crypto.randomUUID();
        const path = market + '/' + item.listingId;
        // The sheet may be dismissed while the server is reserving the card.
        buy.disabled=true;
        let result;
        try { result=await client.post(path + '/lock', { walletAddress:wallet },key); }
        finally { buy.disabled=false; }
        const { seller, team, memo, deadline, lockUntil } = lockedPlan(item,result,wallet,settings);
        const { to:sellerAddress, a9AmountRaw:sellerA9Raw } = seller;
        const { to:teamWallet, a9AmountRaw:teamFeeA9Raw } = team;
        connected();
        item.status='LOCKED';
        const reserved=node('a','inline',t('已锁单，可在订单中查看。','Reserved. Check Orders for updates.'));
        reserved.href='#/market/history';
        buy.replaceWith(reserved);
        if(!el.isConnected || !sheet.closest('dialog')?.open) return;
        sheet.closest('dialog').close();
        // The original Buy button is gone. Give the review a safe return target.
        reserved.focus({preventScroll:true});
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
            [t('请在此时间前确认','Confirm by'), time(deadline,t)],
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
          orderMemo:memo,
          confirm:id => confirmMarket(id,memo,true),
        });
        },true));
      },true));
    } else card.append(note(t('仅查看','View only')));
    return {card,number:serial?null:number,price:item.askA9Raw,index};
  }

  function official(parent,tier) {
    const spec = settings.tiers?.[tier];
    const total = spec?.officialCapPriceRaw;
    if (spec?.tier !== tier || !amount(total) || !amount(spec.faceValueRaw)) return;
    const title = t('官方购卡','Official card') + ' · ' + tier;
    const card = panel(title,spec);
    card.append(row(t('封顶价','Cap price'),...a9(total)),note(t('绑定卡，不可交易。','Bound card. Non-tradable.')));
    if (enabled('officialCapEnabled')) {
      card.append(button(t('核对购卡','Review purchase'),trigger=>cardReview({ title,tier,total,bound:true,trigger }),true));
    } else card.append(note(readOnly));
    parent.append(card);
  }

  function priceEditor(block,item,current=null,changed,picker,ids) {
    const form=node('div','set-price');
    const input=node('input');
    input.inputMode='decimal';
    input.autocomplete='off';
    input.onfocus=()=>{
      (window.visualViewport||window).addEventListener('resize',keepPriceVisible);
      requestAnimationFrame(keepPriceVisible);
    };
    input.onblur=()=>(window.visualViewport||window).removeEventListener('resize',keepPriceVisible);
    const chosen=()=>picker?.value||item.cardId;
    const draft=()=>{
      const origin=ids?.find(entry=>entry[0]===chosen())?.[2];
      input.dataset.draft=['price',chosen(),item.tier,origin,current,fees.feeBps,fees.discountFeeBps].join(':');
    };
    draft();
    input.placeholder=t('标价，至少 1 A9','Price, minimum 1 A9');
    input.setAttribute('aria-label',input.placeholder);
    const chips=node('div','price-chips');
    const info=node('div','proceeds');
    const format=n=>raw(n).replaceAll(',','');
    const presets=[10,20,30].map(pct=>format(BigInt(item.faceValueRaw)*BigInt(pct)/100n));
    for (const [i,label] of ['10%','20%','30%',t('自定义','Custom')].entries()){
      const chip=node('button','',label);
      chip.onclick=()=>{
        if(input.disabled)return;
        input.value=presets[i]||'';
        update();
        if(i===3)input.focus();
        else requestAnimationFrame(()=>{
          if(!submit.isConnected || current || document.hidden)return;
          const nav=document.querySelector('#header nav');
          const bottom=nav && getComputedStyle(nav).position==='fixed'?nav.getBoundingClientRect().top:innerHeight;
          const covered=submit.getBoundingClientRect().bottom-bottom+12;
          if(covered>0)window.scrollBy({top:covered,behavior:'instant'});
        });
      };
      chips.append(chip);
    }
    const kind=item.tier==='T1' ? (item.starter?t('新人 T1','Starter T1'):t('普通 T1','Regular T1')) : item.tier;
    const confirm=t('确认上架 1 张'+kind,'Confirm listing · 1 '+kind);
    const estimate=t('按标准费率估算，锁单时确认折扣。','Est. standard fee. Discount set at lock.');
    const basis=node('div','sale-basis',t('按卡面额度定价','Price as % of face value'));
    const example=node('span');
    basis.append(example);
    let quoted=null,key,posting=false;
    if(picker)picker.onchange=()=>{
      key=null;
      input.value='';
      draft();
      update();
    };
    const submit=button(current?t('确认改价','Confirm new price'):confirm,async()=>{
      allowed('marketEnabled');
      const value=price(input.value),id=chosen();
      check(!posting && value && value===quoted && cardId.test(id));
      if(current){
        check(current===item.listingId && item.sellerWalletKey===wallet && item.status==='OPEN');
        input.disabled=true;
        try {
          const order=await client.patch(market+'/'+current,{askA9Raw:value});
          check(order?.status==='OPEN' && order.cardId===id && order.askA9Raw===value &&
            listingId.test(order.listingId) && current===order.listingId && order.sellerWalletKey===wallet);
          if(!active())return;
          onChange?.();
          item.askA9Raw=value;
          block.closest('dialog')?.close();
          changed();
        } finally {input.disabled=false;}
        return;
      }
      const source=ids.find(slot=>slot[0]===id);
      check(source,'CARD_CHANGED');
      const sheet=workbench(root,t,t('核对上架信息','Review listing'));
      const dialog=sheet.closest('dialog');
      sheet.classList.add('sale-review');
      sheet.append(row(t('本次上架','Listing'),t('1 张','1 ')+kind),row(t('卡号','Card ID'),id),
        row(t('标价','Price'),...a9(value)),...proceeds(value),note(estimate));
      if(item.starter)sheet.append(starterTerms(t,node));
      const back=button(t('返回修改','Edit listing'),()=>dialog.close());
      const list=button(confirm,async()=>{
        allowed('marketEnabled');
        check(!posting && dialog.open && block.isConnected && chosen()===id && price(input.value)===value);
        posting=input.disabled=submit.disabled=true;
        if(picker)picker.disabled=true;
        try {
          // A display snapshot can be reused within a paint, never for posting.
          // Probe the authenticated session, current fee pair and exact card.
          const reviewing=()=>dialog.open && block.isConnected && !document.hidden && isCurrent?.()!==false;
          let mine,c;
          try {
            await client.check(wallet);
            if(!reviewing())return;
            [mine,c]=await Promise.all([client.get('/api/cards/mine?review=1'),client.get('/api/config')]);
          } catch(error) {
            if(failureNotice(error,t))throw error;
            check(false,'SALE_RECHECK');
          }
          if(!reviewing())return;
          allowed('marketEnabled');
          const cfg=c?.questCards, updated=marketFeeConfig(cfg);
          check(checkoutAvailable(c,surface) && !c.stale && !c.degraded &&
            cfg?.enabled===true && cfg.marketEnabled===true && address(cfg.teamWalletAddress)===team &&
            updated?.feeBps===fees.feeBps && updated.discountFeeBps===fees.discountFeeBps &&
            cfg.tiers?.[item.tier]?.faceValueRaw===item.faceValueRaw,'QUOTE_CHANGED');
          const fresh=tradeInventory(mine,wallet,cfg,true).groups[item.starter?'starter':item.tier];
          check(chosen()===id && price(input.value)===value &&
            fresh?.some(([ref,no,origin])=>ref===id && origin===source[2] && no===source[1]),'CARD_CHANGED');
          key ||= crypto.randomUUID();
          const order=await client.post(market,{walletAddress:wallet,cardId:id,askA9Raw:value},key);
          check(order?.status==='OPEN' && order.cardId===id && order.askA9Raw===value &&
            order.tier===item.tier && order.faceValueRaw===item.faceValueRaw &&
            listingId.test(order.listingId) && order.sellerWalletKey===wallet);
          if(!active())return;
          dialog.close();
          onChange?.();
          const listed=row(t('已上架','Listed'),...a9(value));
          listed.setAttribute('role','status');
          block.replaceChildren(listed,row(t('卡片','Card'),kind),row(t('卡号','Card ID'),id));
          details(block,t('订单明细','Order details'),'order',order.listingId);
          block.append(button(t('继续上架','List another'),changed));
        } finally {
          posting=input.disabled=submit.disabled=false;
          if(picker)picker.disabled=false;
        }
      },true);
      sheet.append(back,list);
    },true);
    function proceeds(value){
      const cost=fee(value,fees.feeBps);
      return [row(t('预计手续费','Est. fee')+' · '+raw(fees.feeBps,2)+'%',...a9(cost)),
        row(t('预计实收','Est. proceeds'),...a9((BigInt(value)-BigInt(cost)).toString()))];
    }
    function update(){
      const value=price(input.value);
      if(quoted!==value)key=null;
      quoted=value;
      submit.disabled=!value;
      const index=presets.indexOf(input.value);
      example.textContent=index<0?'':raw(item.faceValueRaw)+' × '+(index+1)*10+'% = '+raw(value)+' A9';
      [...chips.children].forEach((c,i)=>c.setAttribute('aria-pressed',String(i===3?!presets.includes(input.value):presets[i]===input.value)));
      if(!value){
        info.replaceChildren(note(t('最低 1 A9，最多 9 位小数。','Minimum 1 A9. Up to 9 decimal places.')));
        return;
      }
      info.replaceChildren(...proceeds(value));
    }
    input.oninput=update;
    if(current) input.value=format(item.askA9Raw);
    update();
    form.append(basis,chips,input,info,note(estimate),submit);
    block.append(form);
  }

  // A filter change can replace the row during verification. Keep exactly one
  // request per order and deliver its receipt to the latest visible control.
  const checks = new WeakMap();
  function checkOrder(block,item,confirm) {
    const view=checks.get(item) || {};
    view.block=block;
    view.check=button(t('核对原订单','Check original order'),async ()=>{
      if (checks.has(item)) return;
      checks.set(item,view);
      try { await confirm(view); }
      finally {
        checks.delete(item);
        view.check.disabled=false;
      }
    });
    view.check.disabled=checks.has(item);
    block.append(view.check);
  }
  let showReceipt;
  function order(item) {
    const id = item.listingId;
    const seller = item.role === 'seller';
    const state = {
      OPEN:t('在售','Listed'), LOCKED:t('已锁单','Reserved'), FILLED:t('已成交','Filled'), CANCELLED:t('已撤单','Cancelled'),
    }[item.status] || t('待核对','Under review');
    const title=(seller ? t('卖出','Sell') : t('买入','Buy')) + ' · ' + item.tier;
    const positive=item.status==='FILLED' || item.status==='OPEN';
    const badge=item.status==='LOCKED' ? null : node('span',positive?'trade-state positive':'trade-state',state);
    const block=panel(badge ? title : title+' · '+state,item,badge);
    block.append(row(t('标价','Price'),...a9(item.askA9Raw)));
    const refs=details(block,t('订单明细','Order details'),'order',id,foldedReference);
    if (!listingId.test(id)) return block;
    if (item.status === 'FILLED') {
      if (item.buyTxHash) refs.insertAdjacentHTML('beforeend',foldedReference(t,t('交易记录','Trade receipt'),'tx',item.buyTxHash));
      if (item.feeTxHash) refs.insertAdjacentHTML('beforeend',foldedReference(t,t('手续费记录','Fee receipt'),'tx',item.feeTxHash));
    } else if (item.status==='OPEN' && seller && item.sellerWalletKey===wallet) {
      manage(block,item,()=>block.replaceWith(order(item)));
    } else if (item.status === 'LOCKED') {
      block.classList.add('reservation');
      countdown(block.firstElementChild,item.lockUntil);
      if (item.lockUntil) block.append(row(t('锁单截止','Lock expires'),time(item.lockUntil,t)));
      // Keep payment warnings first. The generic reminder follows the check
      // button so a wrapped notice cannot push the action behind mobile nav.
      let reminder;
      if (item.reconcileStatus === 'PARTIAL_PAYMENT') block.append(node('p','payment-warning',failure({code:'PARTIAL_PAYMENT_DETECTED'})));
      else if (item.reconcileStatus === 'REFUND_REVIEW') block.append(node('p','payment-warning',t('退款审核中，请勿重复付款。','Refund under review. Do not pay again.')));
      else if (!seller) reminder=note(retry);
      if (item.role === 'buyer' && item.buyerWalletKey === wallet && validMemo(id,item.orderMemo)) {
        checkOrder(block,item,async view=>{
          const result=await confirmMarket(id,item.orderMemo,false,item);
          const filled=order(item);
          const receipt=note(result);
          receipt.setAttribute('role','status');
          filled.append(receipt);
          if (view.block.isConnected) view.block.replaceWith(filled);
          else showReceipt?.(filled);
        });
      }
      if (reminder) block.append(reminder);
      block.append(refs);
    }
    if (Number.isSafeInteger(item.updatedAt) && item.updatedAt>0)
      refs.setAttribute('data-updated',item.updatedAt);
    return block;
  }

  const confirmed=new WeakMap();
  function pending(item) {
    const {kind,tier,intentId:id} = item;
    const block = panel((kind === 'FUSE' ? t('合成','Fusion') : t('官方购卡','Official card')) + ' · ' + tier);
    block.classList.add('payment-order');
    details(block,t('付款单','Payment order'),'intent',id,foldedReference);
    block.append(row(t('金额','Amount'),...a9(item.amountRaw)));
    if (confirmed.has(item)) {
      const done=note(confirmed.get(item));
      done.setAttribute('role','status');
      block.append(done);
      return block;
    }
    countdown(block,item.expiresAt);
    if (item.status === 'REVIEW') block.append(note(t('等待人工审核。','Awaiting manual review.')));
    block.append(note(retry));
    if (intentId.test(id) && tiers.includes(tier) && ['FUSE','OFFICIAL_CAP'].includes(kind)) {
      checkOrder(block,item,async view=>{
        confirmed.set(item,await confirmCard(id,kind,tier));
        if (view.block.isConnected) view.block.replaceWith(pending(item));
      });
    }
    return block;
  }

  // Preserve cursors, sorting and the selected filter when appending another page.
  async function collection(parent,paths,draw,append) {
    const lists=paths.map(()=>[]);
    const content=node('div','collection');
    parent.append(content);
    const current=()=>active() && root.contains(parent);
    const paint=()=>{if(current())draw(content,lists,paint);};
    await Promise.all(paths.map(async(path,i)=>{
      const more=button(t('加载更多','Load more'),next);
      let cursor, initialError;
      async function next(){
        const result=await client.get(path+(cursor?(path.includes('?')?'&':'?')+'cursor='+encodeURIComponent(cursor):''));
        if(!current())return;
        check(Array.isArray(result?.items));
        initialError?.remove();
        if(append)append(lists[i],result.items,Boolean(result.nextCursor && result.nextCursor!==cursor));
        else lists[i].push(...result.items);
        if(result.nextCursor && result.nextCursor!==cursor){
          cursor=result.nextCursor;
          parent.append(more);
        } else more.remove();
        paint();
      }
      try {await next();}
      catch (error) {
        if(!current())return;
        initialError=note(failureNotice(error,t) || t('加载失败，稍后重试。','Could not load. Try again shortly.'));
        parent.append(initialError,more);
      }
    }));
  }

  function fusion(groups) {
    const blocks = [];
    for (const tier of tiers.slice(0,4)) {
      const recipe = settings.fusionRecipes?.[tier];
      if (recipe?.fromTier !== tier || recipe.toTier !== tiers[tiers.indexOf(tier)+1] ||
        recipe.recipeVersion !== 'v3' || recipe.requiredCount !== 10 || !amount(recipe.feeA9Raw)) continue;
      const {toTier,requiredCount,feeA9Raw:total} = recipe;
      for (const bound of tier === 'T1' ? [false,true] : [false]) {
        const group = groups[bound ? 'starter' : tier] || [];
        const title=tier+' → '+toTier;
        const ready=group.length>=requiredCount;
        const block=node('article','panel forge-row'+(ready?' ready':''));
        const track=node('progress');
        track.max=requiredCount;
        track.value=Math.min(group.length,requiredCount);
        track.setAttribute('aria-label',title);
        const desc=node('div','forge-info');
        const name=node('b','',title);
        name.append(node('small','',bound?t('新人卡','Starter'):t('普通卡','Regular')));
        const [cost,exact]=a9(total);
        const sub=node('small','forge-cost');
        sub.append(node('span','',ready?t('可合成 ','Can fuse × ')+Math.floor(group.length/requiredCount)+t(' 张',''):group.length+'/'+requiredCount),
          node('span','',t('合成费 ','Fee ')+cost));
        sub.title=exact;
        desc.append(name,track,sub);
        const face=art(settings.tiers[tier]);
        stack(face,group.length);
        block.append(face,desc);
        blocks.push(block);
        if(!ready){
          const missing=requiredCount-group.length;
          if(!bound){
            const link=node('a','btn',t('去买卡 · 差 '+missing,'Buy · '+missing+' short'));
            link.href='#/market?tab=trade&view=buy&tier='+tier;
            block.append(link);
          }else block.append(note(t('还差 ','Need ')+missing));
          continue;
        }
        if(!enabled('fuseEnabled')){block.append(note(t('未开放','Paused')));continue;}
        block.append(button(t('立即合成','Fuse now'),trigger=>{
        const sheet=workbench(root,t,title);
        const preview=node('div','forge-preview');
        const source=art(settings.tiers[tier]);
        source.setAttribute('aria-hidden','true');
        const quantity=node('b','stack-quantity');
        source.append(quantity);
        const arrow=node('span','recipe-arrow');
        arrow.innerHTML=icon('arrowRight',22);
        preview.append(source,arrow,art(settings.tiers[toTier]));
        sheet.append(preview,row(t('合成费','Fusion fee'),...a9(total)),row(networkFee,gas(1n)),
          note(bound?t('消耗 10 张新人卡，获得 1 张绑定 T2，不可交易。','Use 10 starter cards for one bound T2. It cannot be sold.'):
            t('消耗 10 张普通卡，合成后仍可交易。','Use 10 regular cards. The new card can be sold.')));
        const details = node('details','card-selection');
        const summary = node('summary');
        const boxes = [];
        const selected = ()=>boxes.filter(el=>el.checked).map(el=>el.value);
        const auto=node('button','inline');
        auto.type='button';
        auto.onclick=()=>{
          const clear=selected().length===requiredCount;
          for (const [i,box] of boxes.entries()) box.checked=!clear && i<requiredCount;
          update();
        };
        const submit = button(t('核对合成','Review fusion'),()=>{
          const ids = selected();
          check(ids.length === requiredCount && new Set(ids).size === requiredCount);
          sheet.closest('dialog').close();
          return cardReview({ title,tier,total,ids,bound,trigger });
        },true);
        function update() {
          const count = selected().length;
          quantity.textContent='×'+count;
          stack(source,count);
          preview.classList.toggle('incomplete',count!==requiredCount);
          summary.textContent = t('选择卡片','Select cards') + ' · ' + count + ' / ' + requiredCount;
          auto.textContent=count===requiredCount?t('清空选择','Clear'):t('默认选择','Reset');
          submit.disabled = count !== requiredCount;
          for (const box of boxes) {
            const disabled = !box.checked && count === requiredCount;
            if (box.disabled !== disabled) box.disabled = disabled;
          }
        }
        // Keep every card ID searchable inside the native disclosure. Only
        // the default selection needs live controls until it is expanded.
        const list=node('div','card-choices');
        details.append(summary,auto,list);
        for (const id of group) list.append(node('label','bill-row',id));
        function reveal(end) {
          for(let i=boxes.length;i<end;i++){
            const box=node('input');
            box.type='checkbox';
            box.value=group[i];
            box.checked=i<requiredCount;
            box.disabled=!box.checked;
            list.children[i].append(box);
            boxes.push(box);
          }
        }
        reveal(requiredCount);
        const expand=()=>reveal(group.length);
        // Populate before native activation, or on a find-in-page reveal.
        summary.addEventListener('click',expand,{once:true});
        details.addEventListener('toggle',expand,{once:true});
        details.addEventListener('change',update);
        sheet.append(details,submit);
        update();
        },true));
      }
    }
    return blocks.length ? blocks.sort((a,b)=>Number(b.classList.contains('ready'))-Number(a.classList.contains('ready'))) : [note(readOnly)];
  }

  if(tab==='fusion') root.append(node('p','fusion-hint',t('每轮最多 3 张卡。同级 10 合 1，单卡额度升至 10 倍。新人卡单独合成，结果不可交易。','Up to 3 cards per round. Fuse 10 of one tier for 10× the limit. Fuse starters separately for a non-tradable card.')));
  if(!signedIn){root.append(note(login));return;}
  if(tab==='trade' && view==='orders'){
    bindReferenceIcons(root,refs=>{
      if (refs.dataset.updated) {
        refs.append(row(t('更新时间','Updated'),time(Number(refs.dataset.updated),t)));
        delete refs.dataset.updated;
      }
      refs.scrollIntoView({block:'nearest'});
    });
    // Both feeds append independently. A late page must not replace a
    // receipt someone is reading or recreate its action buttons and timers.
    let mode=0, salesShown=0, paidShown=0;
    const empty=note(t('读取中…','Loading…'));
    empty.setAttribute('role','status');
    const tabs=node('nav','segments');
    tabs.setAttribute('aria-label',t('订单筛选','Filter orders'));
    root.append(tabs);
    await collection(root,['/api/market/orders/mine',intents],(content,[sales,paid],paint)=>{
      showReceipt=filled=>{
        if (mode!==2) return;
        empty.remove();
        content.prepend(filled);
      };
      // Keep the focused button in place while orders and cursors update.
      if (!tabs.childElementCount) [t('进行中','Active'),t('我的挂单','My listings'),t('历史成交','History')].forEach((label,i)=>{
        const tab=node('button','',label);
        tab.onclick=()=>{
          if(mode===i)return;
          mode=i;
          salesShown=paidShown=0;
          content.replaceChildren();
          paint();
        };
        tabs.append(tab);
      });
      [...tabs.children].forEach((tab,i)=>tab.setAttribute('aria-pressed',String(i===mode)));
      const rows=sales.slice(salesShown).filter(o=>mode===0 ? o.status==='LOCKED' :
        mode===1 ? o.status==='OPEN' : !['OPEN','LOCKED'].includes(o.status)).map(order);
      if (rows.length) {
        const firstPayment=content.querySelector('.payment-order');
        if (firstPayment) firstPayment.before(...rows);
        else content.append(...rows);
      }
      if (mode===0) content.append(...paid.slice(paidShown).filter(o=>!confirmed.has(o)).map(pending));
      salesShown=sales.length;
      paidShown=paid.length;
      if (empty.nextSibling) empty.remove();
      if (!content.firstChild) content.append(empty);
    });
    empty.textContent=t('已加载记录中暂无此类订单','No matches in loaded orders');
    return;
  }
  if(tab==='trade' && view==='buy'){
    if(!enabled('marketEnabled'))root.append(note(readOnly));
    const controls=node('div','buy-controls');
    const choices=node('div','tier-filter');
    choices.setAttribute('role','group');
    choices.setAttribute('aria-label',t('按等级筛选','Filter by tier'));
    const sort=node('select');
    sort.setAttribute('aria-label',t('排序','Sort'));
    for(const label of [t('最低价','Lowest price'),t('售价占比','Lowest ratio'),t('最新上架','Newest')])sort.append(node('option','',label));
    controls.append(choices,sort);
    root.append(controls);
    let selected=tiers.includes(filter)?filter:'';
    const results=node('div','tx-list');
    root.append(results);
    let repaint=()=>{}, prints;
    sort.onchange=()=>repaint();
    const chips=['',...tiers].map(tier=>{
      const chip=node('button','',tier||t('全部','All'));
      chip.onclick=()=>{if(selected!==tier)void selectTier(tier);};
      choices.append(chip);
      return {tier,chip};
    });
    async function selectTier(tier){
      selected=tier;
      for(const {tier:value,chip} of chips)chip.setAttribute('aria-pressed',String(value===selected));
      // Every tier has its own server-filtered cursor. Detaching the previous
      // collection also fences off late responses from another tier.
      prints?.disconnect();
      prints=undefined;
      repaint=()=>{};
      const page=node('div','tx-list');
      const loading=note(t('读取中…','Loading…'));
      loading.classList.add('loading-sheen');
      loading.setAttribute('role','status');
      page.append(loading);
      results.replaceChildren(page);
      const path=market+'?view=page'+(tier?'&tier='+encodeURIComponent(tier):'');
      // Reuse controls only for this response object in this tier. Never
      // move a pending action or its retry key to a new listing snapshot.
      const tiles=new Map();
      const grid=node('div','offer-grid');
      const scope=note(t('仅对已加载的挂单排序','Sorted within loaded listings'));
      let hasMore=false;
      await collection(page,[path],(content,[items],paint)=>{
        loading.remove();
        repaint=paint;
        const matching=items.filter(o=>{
          if(o.status==='OPEN' && (!tier||o.tier===tier) && tiers.includes(o.tier) &&
              typeof o.cardId==='string' && cardId.test(o.cardId) && typeof o.listingId==='string' &&
              listingId.test(o.listingId) && amount(o.askA9Raw) && amount(o.faceValueRaw)) return true;
          tiles.set(o.listingId,null);
          return false;
        });
        // Canonical positive decimal strings sort exactly by length then
        // digits, including amounts too large to represent as Numbers.
        const sortBy=sort.selectedIndex;
        matching.sort((a,b)=>{
          if(sortBy===2)return b.createdAt-a.createdAt;
          const x=a.askA9Raw, y=b.askA9Raw;
          if(sortBy!==1 || a.faceValueRaw===b.faceValueRaw)
            return x.length-y.length || (x<y?-1:x>y?1:0);
          const left=BigInt(x)*BigInt(b.faceValueRaw),right=BigInt(y)*BigInt(a.faceValueRaw);
          return left<right?-1:left>right?1:0;
        });
        // Append in place when loading a page. For a resort only move cards
        // that changed position, preserving focus and the artwork subtree.
        let next=grid.firstElementChild;
        for(const [i,item] of matching.entries()){
          let tile=tiles.get(item.listingId);
          if(!tile || tile.price!==item.askA9Raw) {
            tile=purchase(item,i,paint);
            tiles.set(item.listingId,tile);
          }
          else if(tile.number && !item.starter && tile.index!==i){
            tile.number.textContent=position(item,i);
            tile.index=i;
          }
          const card=tile.card;
          if (item.tier==='T4' || item.tier==='T5') {
            // A first-row rare print should start in the very first layout,
            // also when a filter or re-sort has just brought it to the top.
            if (i<2) {
              prints?.disconnect();
              prints=null;
              grid.removeAttribute('data-wait-print');
            } else {
              if (prints===undefined) prints=watchPrints(grid);
              if (grid.hasAttribute('data-wait-print')) prints.observe(card.querySelector('.pass'));
            }
          }
          if (card===next) next=next.nextElementSibling;
          else if (grid.moveBefore && card.isConnected) grid.moveBefore(card,next);
          else grid.insertBefore(card,next);
        }
        while(next){
          const stale=next;
          next=next.nextElementSibling;
          stale.remove();
        }
        if(!matching.length)content.replaceChildren(note(t('暂无挂单。','No listings.')));
        else {
          if(!grid.isConnected) content.replaceChildren(grid);
          if(sortBy && hasMore)content.prepend(scope);
          else scope.remove();
        }
      },(items,batch,more)=>{
        hasMore=more;
        // A repriced listing can move past the cursor between reads. Keep the
        // first snapshot and its retry key until the user refreshes this tier.
        for(const item of batch){
          if(!item || tiles.has(item.listingId))continue;
          tiles.set(item.listingId,null);
          items.push(item);
        }
      });
      loading.remove();
    }
    await selectTier(selected);
    const caps=node('details','caps panel');
    caps.append(node('summary','',t('官方直购 · T4 / T5 绑定卡','Official · Bound T4 / T5')));
    official(caps,'T4');
    official(caps,'T5');
    root.append(caps,note(allowance));
    return;
  }
  if(tab!=='fusion' && (tab!=='trade' || view!=='sell'))return;
  if(!enabled(tab==='fusion'?'fuseEnabled':'marketEnabled')) root.append(note(readOnly));
  await load(root,async()=>{
    const [res,offers]=await Promise.all([client.get('/api/cards/mine'),tab==='fusion'?null:client.get(market+'?view=floors').catch(()=>null)]);
    if(tab==='fusion'){
      const inventory=Object.create(null);
      const seen=new Set();
      for(const c of res.cards){
        if(c?.status!=='OWNED' || !tiers.includes(c.tier) || typeof c.cardId!=='string' || !cardId.test(c.cardId) ||
            (c.ownerWalletKey && c.ownerWalletKey!==wallet) || seen.has(c.cardId))continue;
        seen.add(c.cardId);
        const starter=c.tier==='T1' && c.sourceKind==='NEWBIE_FREE';
        if(c.fusable!==true || (c.tradable!==true && !starter))continue;
        const key=starter?'starter':c.tier;
        (inventory[key] ??= []).push(c.cardId);
      }
      return fusion(inventory);
    }
    const {groups:inventory,breakdown}=tradeInventory(res,wallet,settings,true);
    const groups=[];
    for(const tier of tiers){
      const counts=breakdown.get(tier);
      const first=tier==='T1';
      const preferred=first && filter===tier && ['regular','starter'].includes(group) ? group : null;
      if(!counts.tradable && !preferred)continue;
      const starter=first && (preferred?preferred==='starter':!counts.regular);
      const key=starter?'starter':tier;
      const ids=inventory[key];
      const item={tier,starter,faceValueRaw:counts.face,cardId:ids?.[0][0]};
      const block=first?node('section','panel tx-block trade-first'):panel(tier+t(' 可交易 × ',' tradable × ')+counts.tradable,item);
      block.classList.add('sale-card');
      if(tier===filter)groups.unshift(block);
      else groups.push(block);
      if(first)tradeGroups(block,t,counts,node,starter?'starter':'regular');
      // A group explicitly chosen in the Vault may have gone away. Keep the
      // surviving group visible but never silently put it in the editor.
      if(!ids){block.append(note(failure({code:'CARD_CHANGED'})));continue;}
      if(starter)block.append(starterTerms(t,node));
      const floor=offers?.floorByTier?.[tier]?.floorA9Raw || offers?.items?.find(o=>o.tier===tier && o.status==='OPEN')?.askA9Raw;
      const values=node('div','sale-values');
      values.append(row(t('单卡额度','Face value'),...a9(item.faceValueRaw)),row(t('参考地板价','Floor price'),...a9(floor)));
      block.append(values);
      let picker;
      if(enabled('marketEnabled')){
        const field=node('div','sale-picker');
        const kind=first?(starter?t('新人 T1','Starter T1'):t('普通 T1','Regular T1')):tier;
        const label=node('label','',t('上架 1 张','List 1 ')+kind);
        picker=node('select');
        picker.dataset.draft='sale-card:'+key;
        for (const [id,no] of ids) {
          const option=node('option','',Number.isSafeInteger(no)&&no>0?'#'+no+' · '+id:id);
          option.value=id;
          picker.append(option);
        }
        const copy=node('button');
        copy.type='button';
        copy.title=t('复制卡号','Copy card ID');
        copy.setAttribute('aria-label',copy.title);
        copy.innerHTML=icon('copy',16);
        // Keep the native menu with both searchable references. Its closed
        // form otherwise clips the last digits beneath the arrow on phones.
        const choice=node('span','sale-choice');
        const selected=node('span');
        selected.setAttribute('aria-hidden','true');
        const showId=()=>{
          const serial=ids[picker.selectedIndex]?.[1];
          copy.dataset.copyRef=picker.value;
          selected.replaceChildren(picker.value);
          if(Number.isSafeInteger(serial) && serial>0)selected.prepend(node('small','','#'+serial));
        };
        showId();
        picker.addEventListener('change',showId);
        choice.append(selected,picker);
        label.append(choice);
        field.append(label,copy);
        block.append(field);
      }else details(block,t('卡号明细','Card ID'),'id',item.cardId);
      if(enabled('marketEnabled'))priceEditor(block,item,null,()=>renderCardsView(
        {host,t,client,config,tab,view,wallet,canPay,present,onFusion,onChange,tier,group,surface,current:isCurrent},ui,trade),picker,ids);
    }
    if(!groups.length){
      const link=node('a','btn',t('暂无可交易卡 · 去开启秘境','No tradable cards · Browse realms'));
      link.href='#/market';
      return [link];
    }
    return groups;
  });
}
