import * as accountUI from './account-ui.js';
import { planTotal, readPlan, validPlanCard } from './preselection-store.js';
import { stakeClock, firstStakeTerms, changedCards } from './first-stake.js';
import { V175_CODE } from '../../../backend/src/v175/constants.mjs';
import { pinnedTicketAddress, pinnedWalletAddress } from '../../../backend/src/v175/address.mjs';
import { parseTonAddress, normalizeTonAddress } from '../../../backend/src/ton-address.mjs';
import { V15_GAS, buildV15StakeTx, buildV17EarlyExitTx, buildV175ClaimTx } from '../../../backend/src/vendor/v15-tx.js';

const now = () => Math.floor(Date.now() / 1000);
const uint = value => typeof value === 'string' && /^(0|[1-9]\d{0,36})$/.test(value);
const settled = new Set(['SUCCEEDED','FAILED_PERMANENT','TECHNICAL_ABORTED']);
const readTTL = r => settled.has(r.state) ? 60000 : 15000;
const stakePath = '/api/cards/stake-intent';
const orderId = /^qsi_[a-f0-9]{12}$/;
const cardId = /^qc_[a-f0-9]{12}$/;
const address = value => {
  const parsed = parseTonAddress(value);
  return parsed?.workchain === 0 && !parsed.testOnly && parsed.hash.some(Boolean) ? normalizeTonAddress(value) : null;
};

function requireState(ok, code = 'SIGNING_STATE_UNAVAILABLE') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export function windowOpen(round, at = now()) {
  return round?.state === 'STAKING_OPEN' && Number.isSafeInteger(round.stakeOpenAt) &&
    Number.isSafeInteger(round.stakeCloseAt) && round.stakeOpenAt > 0 &&
    round.stakeOpenAt <= at && round.stakeCloseAt > at + 30 && round.stakeCloseAt <= 0xffffffff;
}

function exitQuote(ticket) {
  if (!uint(ticket.amountRaw) || !BigInt(ticket.amountRaw)) return false;
  const principal = BigInt(ticket.amountRaw);
  const refund = principal * 85n / 100n;
  return ticket.canEarlyExit === true && ticket.roundState === 'STAKING_OPEN' && ticket.principalDone === false &&
    ticket.earlyExitRefundRaw === String(refund) && ticket.earlyExitBurnRaw === String(principal - refund);
}

function claimQuote(ticket) {
  return ticket.canClaim === true && settled.has(ticket.roundState) &&
    [ticket.claimablePrincipalRaw, ticket.claimableRewardRaw, ticket.claimableTotalRaw].every(uint) &&
    BigInt(ticket.claimableTotalRaw) > 0n && ticket.actionableClaimRaw === ticket.claimableTotalRaw &&
    BigInt(ticket.claimablePrincipalRaw) + BigInt(ticket.claimableRewardRaw) === BigInt(ticket.claimableTotalRaw);
}

// The wallet callback is only a cue to refresh. The server resolves the deposit
// from the original intent ID. No client-provided amount or wallet BOC is proof.
// The standalone entry supplies its own UI. The Mini loader passes the one it already has.
export const renderRound = ctx => renderRoundView(ctx,accountUI);
export async function renderRoundView({ host, t, client, config, rounds, wallet, canPay, present, onMine,
  fromPlan, surface, roundReceived, canPayAt, reloadRound, current:isCurrent = () => true }, ui) {
  const {a9Line,cardFace,element,billRow:line,note,transactionList,reference,failureNotice}=ui;
  const amount = value => uint(value) ? a9Line(value) : ['—'];
  const notice = note('');
  notice.setAttribute('role','status');
  const {root,active,button} = transactionList(host,'tx-list stake-list',feedback,notice);
  const connected = () => requireState(active() && isCurrent() && wallet && address(wallet) === wallet, 'WALLET_CHANGED');
  if (!wallet || address(wallet) !== wallet) {
    root.append(note(t('连接钱包查看冲关卡和锁仓记录。','Connect to see cards and stakes.')));
    return;
  }
  const id = config?.poolState?.currentRoundId;
  const rc = address(config?.contracts?.roundController);
  const master = address(config?.contracts?.jettonMaster);
  const current = Array.isArray(rounds) ? rounds.at(-1) : null;
  const first = id === 1;
  const restorePlan = first && fromPlan && config.firstRound?.enabled !== false;
  const clock = first ? stakeClock(current,roundReceived) : null;
  const stakeNow = clock?.seconds || now;
  const fresh = (at, ttl) => {
    const ms = first ? clock.milliseconds() : Date.now();
    return Number.isSafeInteger(at) && at <= ms + 5000 && ms - at < ttl;
  };
  const accepting = round => windowOpen(round,stakeNow()) && (!first || (!document.hidden && navigator.onLine !== false));
  const userPath = '/api/user/' + encodeURIComponent(wallet);
  const balancePath = userPath + '?view=balance&fresh=1';
  const cards = config?.questCards;
  const roundName = n => t('第 ' + n + ' 轮','Round ' + n);
  const attached = t('随交易附带，另付网络费','Attached, plus network fees');
  const stakeFee = ui.raw(V15_GAS.STAKE_TOTAL_NANO).replace(/^(\d+)$/,'$1.00').replace(/\.(\d)$/,'.$10') + ' GRAM';
  const retry = t('请查看原订单，不要重复签名。','Check the original order. Do not sign again.');
  const viewOnly = t('现在只能查看锁仓记录、核对原订单。','You can only view your stake records and check existing orders.');
  const validConfig = c => c?.network === 'mainnet' && c.protocolVersion === 'v17.5' && c.stakeProtocolVersion === 'v17.5' &&
    c.poolState?.dataAvailable === true && c.poolState.currentRoundId === id && Number.isInteger(id) && id > 0 &&
    c.contracts?.stakingEnabled === true && rc && master && address(c.contracts.roundController) === rc &&
    address(c.contracts.jettonMaster) === master && new Set([wallet, rc, master]).size === 3 &&
    Object.entries(V175_CODE).every(([key, hash]) => c.contractCodeHashes?.[key] === hash) &&
    c.isDemo !== true && c.mode !== 'demo' && fresh(c.syncedAt, 60000) && (!first || !c.stale && !c.degraded);
  const validRound = (r, n) => r?.roundId === n && r.protocolVersion === 'v17.5' && r.network === 'mainnet' &&
    address(r.controller) === rc && r.isDemo !== true && r.chainReadStale === false && !r.snapshotStale &&
    Number.isSafeInteger(r.pendingDeposits) && r.pendingDeposits >= 0 &&
    fresh(r.chainReadAt,readTTL(r)) && (!first || r.mode !== 'demo' && r.chainReadAt <= r.updatedAt && fresh(r.updatedAt,readTTL(r)));
  const allowStake = c => c.questCards?.enabled === true && c.questCards.stakeEnabled === true &&
    c.questCards.maxSlotsPerRound === 3 && c.questCards.maxNewbieSlotsPerRound === 1;
  const validUser = u => u?.privateDataVisible === true && address(u.walletAddress) === wallet &&
    u.protocolVersion === 'v17.5' && u.ticketsAvailable === true && Array.isArray(u.tickets) &&
    u.ticketRange?.currentRoundId === id;
  const validWallet = u => u?.balanceAvailable === true && uint(u.a9BalanceRaw) && address(u.jettonWallet);
  const gram = u => u?.privateDataVisible === true && address(u.walletAddress) === wallet &&
    u.gramBalanceAvailable === true && uint(u.gramNano) ? BigInt(u.gramNano) : null;
  const ticketQuery = (from,to) => userPath + '?fromRound=' + from + '&toRound=' + to;
  const canSign = validConfig(config);
  const canStake = canSign && (first ? canPayAt?.(clock.milliseconds()) : canPay) === true;

  function panel(title) {
    const block = element('section','panel tx-block');
    block.append(element('h3','',title));
    root.append(block);
    return block;
  }

  function feedback(error) {
    if (first && error?.code === 'PILOT_ACCESS_DENIED') return t('当前账户暂不符合本轮参与条件。','This account is not eligible for this round.');
    if (error?.code === 'INSUFFICIENT_GRAM') return t('请补足另附的 GRAM 和网络费。','Add GRAM for the attached amount and network fees.');
    if (error?.code === 'STAKE_RECHECK') return t('轮次、余额或资格有变化，请刷新后重选。','Round, funds or eligibility changed. Refresh and select again.');
    if (error?.code === 'CARD_NOT_AVAILABLE' && error.issues) return error.issues + t('，请重新选卡。',' · Select again.');
    const proof = error?.proofStatus || error?.details?.proofStatus;
    if (proof === 'ACK_PENDING') return t('锁仓确认中，卡片暂时锁定。请稍后查看。','Stake pending. Cards stay locked. Check back shortly.');
    if (proof === 'REJECTED') return t('A9 已退回或未到账，卡片未消耗。请保留原单待处理。','A9 returned or not received. Cards unused. Keep the order for review.');
    const shared = failureNotice(error, t);
    if (shared) return shared;
    if (error?.code === 'ONCHAIN_TX_PENDING') return t('还没有最终结果。','Waiting for final confirmation. ') + retry;
    if (error?.code === 'INSUFFICIENT_A9') return t('钱包中的 A9 不足，请减少选卡。','Insufficient A9. Select fewer cards.');
    if (error?.code === 'ROUND_ALREADY_PARTICIPATED') return t('本轮已有参与记录。','You already entered this round. ') + retry;
    if (error?.code === 'WALLET_CHANGED') return t('请重新登录原钱包。','Sign in with the original wallet.');
    return t('暂时无法确认结果，请稍后查看记录。','Result pending. Check your records shortly.');
  }

  let revision = 0;
  async function refresh(to = id) {
    const seq = ++revision;
    const validId = Number.isInteger(to) && to > 0 && to <= 0xffffffff;
    const from = validId ? Math.max(1, to - 7) : 0;
    root.replaceChildren(notice, element('p','muted loading-sheen',t('正在核对卡片和锁仓记录…','Checking cards and stakes…')));
    // No historical range can be displayed before Round 1. Keep inventory
    // and pending-order recovery, including their explicit refresh controls.
    const unopened = id === 0 && to === 0 && config.poolState.dataAvailable === true &&
      config.network === 'mainnet' && config.protocolVersion === 'v17.5' &&
      !config.stale && !config.degraded && Array.isArray(rounds) && rounds.length === 0;
    const checking = first && canStake && allowStake(config) && validRound(current,id) && accepting(current);
    const [mine, user, balance, draft] = await Promise.allSettled([
      client.get('/api/cards/mine'), unopened ? null : client.get(validId ? ticketQuery(from, to)+'&view=tickets' : userPath+'?view=tickets'),
      checking ? client.get(balancePath) : null,
      checking && restorePlan ? readPlan({wallet,config,surface}) : null,
    ]);
    if (!active() || !isCurrent() || seq !== revision) return;
    const data = mine.value, portfolio = user.value;
    onMine?.(data);
    root.replaceChildren(notice);
    const heading = element('div','between');
    heading.append(element('h3','',t('我的锁仓','My stakes')), button(t('刷新状态','Refresh'), () => {
      // Public polling keeps a form in place while only timestamps change.
      // Remount with the latest checked snapshot if this form aged out.
      if (first && reloadRound && (!validConfig(config) || !validRound(current,id))) return reloadRound();
      return refresh(to);
    }));
    root.append(heading);
    if (!canSign) root.append(note(viewOnly));
    const orders = Array.isArray(data?.pendingStakeIntents) ? data.pendingStakeIntents : null;
    if (!orders || !Array.isArray(data.cards)) root.append(note(t('暂时看不到卡片和订单，请稍后刷新。','Cards and orders are unavailable. Refresh later.')));
    for (const order of orders || []) if (orderId.test(order?.intentId) && order.walletKey === wallet) recovery(order);
    if (!validId || !validUser(portfolio) || portfolio.ticketRange.fromRound !== from || portfolio.ticketRange.toRound !== to) {
      // No ticket range exists before Round 1. Preserve recovery and any read errors.
      if (id === 0 && orders?.length === 0 && Array.isArray(data.cards)) root.replaceChildren();
      else root.append(note(t('暂时查不到锁仓状态，请稍后刷新。','Stake records are unavailable. Refresh later.')));
      return;
    }
    const tickets = portfolio.tickets;
    const counts = new Map();
    for (const ticket of tickets) counts.set(ticket?.roundId, (counts.get(ticket?.roundId) || 0) + 1);
    // With Round 1 active there can be no legitimate earlier records.
    // Ambiguous private responses must never be interpreted as "not entered".
    const busy = first ? !!(orders?.length || tickets.length) :
      orders?.some(o => o?.roundId === id) || tickets.some(ticket => ticket?.roundId === id);
    if (first && orders?.some(o=>o?.roundId !== id || !orderId.test(o.intentId) || o.walletKey !== wallet))
      root.append(note(t('待确认订单不一致，请刷新核对。','Pending orders conflict. Refresh to check.')));
    if (to === id && !busy && orders && Array.isArray(data.cards)) {
      if (canStake && allowStake(config) && validRound(current,id) && accepting(current) && validWallet(portfolio) &&
          (!first || firstStakeTerms(config,current,surface))) {
        picker(data.cards, portfolio, gram(balance.value), draft.value);
      } else if (canSign) {
        root.append(note(t('锁仓暂停，历史记录可查。','Staking paused. Past stakes are still available.')));
      }
    }
    if (!tickets.length && !busy) root.append(note(t('第 ' + from + '–' + to + ' 轮没有锁仓记录。','No stakes in rounds ' + from + '–' + to + '.')));
    if ([...counts].some(([n,count]) => !Number.isInteger(n) || n < from || n > to || count !== 1))
      root.append(note(t('部分锁仓记录不一致，请刷新后核对。','Some stake records conflict. Refresh to check them.')));
    for (const ticket of [...tickets].sort((a,b) => b?.roundId - a?.roundId)) {
      if (!active() || seq !== revision) return;
      const n = ticket?.roundId;
      if (!Number.isInteger(n) || n < from || n > to || counts.get(n) !== 1) continue;
      ticketPanel(ticket, orders?.some(o => o?.roundId === n), seq);
    }
    const pages = element('div','tx-actions');
    if (from > 1) pages.append(button(t('更早 8 轮','Older rounds'), () => refresh(from - 1)));
    if (to < id) pages.append(button(t('较新轮次','Newer rounds'), () => refresh(Math.min(id, to + 8))));
    if (pages.hasChildNodes()) root.append(pages);
  }

  async function verify(order) {
    connected();
    const result = await client.post('/api/cards/stake-verify', { walletAddress: wallet, intentId: order.intentId });
    connected();
    requireState(result?.intentId === order.intentId && result.walletKey === wallet && result.roundId === order.roundId &&
      result.totalFaceRaw === order.totalFaceRaw && result.status === 'VERIFIED' && result.cardVerified === true && result.stakeTxHash);
    if (order.roundId === 1) requireState(Array.isArray(order.cardIds) && order.cardIds.length > 0 && order.cardIds.length <= 3 &&
      new Set(order.cardIds).size === order.cardIds.length && Array.isArray(result.cardIds) &&
      result.cardIds.length === order.cardIds.length && order.cardIds.every((key,i)=>cardId.test(key) && result.cardIds[i] === key) &&
      /^(?:(?:0x)?[a-f0-9]{64}|[a-z0-9+/_-]{43}=?)$/i.test(result.stakeTxHash));
    return t('锁仓成功，冲关卡已消耗。','Stake confirmed. Cards used.');
  }

  function recovery(order) {
    const block = panel(roundName(order.roundId) + t(' · 等待确认',' · Awaiting confirmation'));
    const status = note(order.reconciliationStatus === 'REVIEW'
      ? t('正在核对，卡片仍锁定。','Under review. Cards stay locked.')
      : retry);
    status.setAttribute('role','status');
    block.classList.add('stake-recovery');
    block.insertAdjacentHTML('beforeend',reference(t,t('原订单','Order'),'intent',order.intentId));
    block.append(line(t('锁仓额度','Stake'), ...amount(order.totalFaceRaw)),status);
    block.append(button(t('核对原订单','Check original order'), async () => {
      // A new check supersedes the previous unsigned result, even on a timeout.
      block.querySelector('[data-cancel]')?.remove();
      status.textContent = t('正在核对原订单…','Checking the original order…');
      try {
        notice.textContent = await verify(order);
        await refresh();
      } catch (err) {
        status.textContent = feedback(err);
        // The list intentionally hides whether signing started. Only an
        // explicit server response can identify a cancellable reservation.
        if (canSign && err?.code === 'STAKE_NOT_PREPARED' && order.reconciliationStatus === 'PENDING') {
          status.textContent = t('尚未签名，撤单可取回卡片。','Not signed. Cancel to release the cards.');
          const cancel = button(t('撤销未签订单','Cancel unsigned order'), async () => {
            connected();
            const result = await client.post(stakePath + '/' + order.intentId + '/cancel', {});
            requireState(result?.intentId === order.intentId && ['CANCELLED','EXPIRED'].includes(result.status));
            notice.textContent = t('订单已关闭，请核对卡片状态。','Order closed. Check your cards.');
            await refresh();
          });
          cancel.dataset.cancel = 'true';
          block.append(cancel);
        }
      }
    }));
  }

  async function recheck(n) {
    connected();
    requireState(canSign);
    const started = performance.now();
    const [c, round] = await Promise.all([client.get('/api/config'), client.get('/api/rounds/' + n)]);
    connected();
    requireState(validConfig(c) && validRound(round,n));
    const u = await client.get(ticketQuery(n,n)+'&fresh=1');
    connected();
    if (first) requireState(clock.sync(round,started,readTTL(round)) && validConfig(c) && validRound(round,n), 'STAKE_RECHECK');
    requireState(validUser(u) && u.ticketRange.fromRound === n && u.ticketRange.toRound === n &&
      u.tickets.every(ticket => ticket?.roundId === n));
    return { c, round, u };
  }

  function picker(items, portfolio, native, draft) {
    const block = panel(roundName(id) + t(' · 插卡锁仓',' · Stake with cards'));
    block.classList.add('stake-picker');
    // Zero is the empty option. Keep just the fields needed to review the
    // stake. The API's full inventory can be released when this read ends.
    const choices = [null], starters = [], seen = new Set(), amounts = new Map();
    const options = document.createDocumentFragment();
    options.append(new Option(t('未选卡','No card'),''));
    for (const c of items) {
      if (c?.status !== 'OWNED' || c.ownerUserId !== wallet || (c.ownerWalletKey && c.ownerWalletKey !== wallet)) continue;
      if (first && !validPlanCard(c,wallet,config)) continue;
      const {cardId:key,tier,sourceKind,faceValueRaw}=c;
      if (typeof key !== 'string' || !cardId.test(key) || typeof tier !== 'string' || !/^T[1-5]$/.test(tier) || !uint(faceValueRaw) ||
          faceValueRaw !== cards.tiers?.[tier]?.faceValueRaw || BigInt(faceValueRaw) < 100000000000n) continue;
      if (seen.has(key)) {
        block.append(note(t('卡片记录重复，请刷新后再试。','Duplicate card records. Refresh and try again.')));
        return;
      }
      seen.add(key);
      const free = sourceKind === 'NEWBIE_FREE';
      if (free) starters.push(choices.length);
      choices.push({cardId:key,tier,faceValueRaw,sourceKind,free});
      if (!amounts.has(tier)) amounts.set(tier,amount(faceValueRaw));
      const [text,exact]=amounts.get(tier);
      const option=new Option((free ? t('新人 ','Starter ') : '')+tier+' · '+text+' · '+key.slice(-6),key);
      option.title=exact;
      options.append(option);
    }
    block.append(line(t('钱包可用','Available'),...amount(portfolio.a9BalanceRaw)));
    let match;
    if (restorePlan) {
      if (draft?.mode === 'mine') {
        const issues = changedCards(draft.cards,items,c=>seen.has(c.cardId) && validPlanCard(c,wallet,config),t);
        if (issues) block.append(note(issues + t('，请重新选卡。',' · Select again.')));
        else {
          match = draft.cards;
          block.append(note(t('已核对预选实卡，尚未锁仓。请确认卡号和金额。','Your selected cards match. Not staked yet. Review the IDs and amounts.')));
        }
      } else block.append(note(t('请重新选择本人实卡，示例卡不能锁仓。','Choose your own cards. Sample cards cannot be staked.')));
    }
    if (choices.length === 1) {
      block.append(note(t('还没有可插入的冲关卡。','No eligible cards yet.')));
      const vault = element('a','btn',t('查看金库','View vault'));
      vault.href='#/rewards?view=benefits';
      block.append(vault);
      return;
    }
    block.append(note(t('每轮一次，选 1–3 张，新人卡限 1 张。按卡面额度从钱包锁入 A9，卡不退。',
      'Once per round, use 1–3 cards (max 1 starter). Stake the same amount of A9 from your wallet. Cards are consumed.')));
    const slots = [];
    const total = line(t('锁仓合计','Total stake'),'');
    total.classList.add('stake-total');
    total.setAttribute('aria-live','polite');
    total.setAttribute('aria-atomic','true');
    const info = note('');
    info.classList.add('stake-gap');
    info.setAttribute('role','status');
    const submit = button(t('核对锁仓','Review stake'), async () => {
      if (first) for (const slot of slots) slot.disabled = true;
      try { await reviewStake(selected(),portfolio); }
      finally { if (first) for (const slot of slots) slot.disabled = false; }
    }, true);
    const selected = () => slots.map(slot=>{
      const card=choices[slot.selectedIndex];
      requireState(card ? slot.value===card.cardId : slot.selectedIndex===0 && !slot.value);
      return card;
    }).filter(Boolean);
    // Only the three slot indices and the free-card group can change.
    let restricted = new Set();
    const update = () => {
      const chosen = selected();
      const next = new Set(chosen.some(c=>c.free) ? starters : []);
      for (const slot of slots) if (slot.selectedIndex>0) next.add(slot.selectedIndex);
      for (const i of next) restricted.add(i);
      for (const slot of slots) {
        const index = slot.selectedIndex;
        for (const i of restricted) {
          const option = slot.options[i];
          const disabled = next.has(i) && index !== i;
          if (option.disabled !== disabled) option.disabled = disabled;
        }
      }
      restricted = next;
      const {principal:value,attached:fee} = planTotal(chosen);
      total.firstElementChild.textContent = t('锁仓合计','Total stake') + ' · ' + chosen.length + '/3';
      [total.lastElementChild.textContent,total.lastElementChild.title]=a9Line(value);
      const short = value - BigInt(portfolio.a9BalanceRaw);
      info.replaceChildren();
      const shortGram = first && (native === null || native <= fee);
      if (!accepting(current)) {
        info.textContent=t('已停止接受锁仓，请刷新本轮状态。','Staking has closed. Refresh to check this round.');
      } else if (short>0n) {
        const [text,exact]=a9Line(short);
        const gap=element('strong','',t('还差 ','Short by ')+text);
        gap.title=exact;
        const link=element('a','inline',t('去秘境商城补齐 ↗','Get A9 in the shop ↗'));
        link.href='#/market';
        info.append(gap,link);
      }
      if (shortGram && accepting(current)) info.append(note(native === null ?
        t('GRAM 余额待核对，请刷新。','GRAM balance unavailable. Refresh to check.') : feedback({code:'INSUFFICIENT_GRAM'})));
      submit.disabled = !chosen.length || short > 0n || shortGram || !accepting(current);
    };
    for (let index = 1; index <= 3; index++) {
      const label = element('label','bill-row stake-slot');
      const caption = element('span','slot-label',t('卡槽 ','Slot ') + index);
      const preview = element('span','slot-face');
      preview.setAttribute('aria-hidden','true');
      caption.prepend(preview);
      const select = element('select','btn');
      select.setAttribute('aria-label',caption.textContent);
      select.append(index === 3 ? options : options.cloneNode(true));
      select.addEventListener('change',()=>{
        update();
        // Mirror the native selection only. The select remains the source of truth.
        const card=choices[select.selectedIndex];
        preview.classList.toggle('released',!card && preview.hasChildNodes());
        preview.innerHTML=card ? cardFace(card.tier,card.faceValueRaw) : '';
      });
      slots.push(select);
      label.append(caption,select);
      block.append(label);
    }
    block.append(total,line(attached,stakeFee),info,submit);
    match?.forEach((card,i)=>{
      slots[i].value = card.cardId;
      slots[i].dispatchEvent(new Event('change'));
    });
    update();
  }

  async function reviewStake(chosen, portfolio) {
    const ids = chosen.map(c => c.cardId);
    const {principal:value,attached:fee} = planTotal(chosen);
    requireState(accepting(current) && ids.length > 0 && ids.length <= 3 && new Set(ids).size === ids.length &&
      chosen.filter(c => c.free).length <= 1 && value <= BigInt(portfolio.a9BalanceRaw));
    let order, used = false, validUntil, checked;
    const seq = revision;
    // A draft is not a reservation. Validate again on both sides of the
    // user's confirmation and bypass the coalesced display-only inventory.
    async function checkStake() {
      const [{c,round,u},mine,balance] = await Promise.all([
        recheck(id), first ? client.get('/api/cards/mine?fresh=1') : null, first ? client.get(balancePath) : null,
      ]);
      connected();
      requireState(seq === revision);
      if (first) {
        requireState(validConfig(c) && validRound(round,id) && firstStakeTerms(c,round,surface) && allowStake(c) &&
          (!restorePlan || c.firstRound?.enabled !== false) &&
          round.stakeOpenAt === current.stakeOpenAt && round.targetPriceUsdE8 === current.targetPriceUsdE8 &&
          round.priceValid === current.priceValid && (!round.priceValid || round.priceUsdE8 === current.priceUsdE8) &&
          Array.isArray(mine?.cards) && Array.isArray(mine.pendingStakeIntents) && !mine.pendingStakeIntents.length &&
          balance?.balanceAvailable === true && balance.a9BalanceRaw === u.a9BalanceRaw, 'STAKE_RECHECK');
        const availableGram = gram(balance);
        requireState(availableGram !== null, 'STAKE_RECHECK');
        requireState(availableGram > fee, 'INSUFFICIENT_GRAM');
        const issues = changedCards(chosen,mine.cards,card=>validPlanCard(card,wallet,c),t);
        if (issues) throw Object.assign(Error('CARD_NOT_AVAILABLE'), {code:'CARD_NOT_AVAILABLE',issues});
      }
      requireState(allowStake(c) && accepting(round) && round.stakeCloseAt === current.stakeCloseAt &&
        !u.tickets.length && validWallet(u) && u.jettonWallet === portfolio.jettonWallet &&
        address(u.jettonWallet) === await pinnedWalletAddress({ owner:wallet, jettonMaster:master }) &&
        chosen.every(card => c.questCards.tiers?.[card.tier]?.faceValueRaw === card.faceValueRaw));
      requireState(BigInt(u.a9BalanceRaw) >= value, 'INSUFFICIENT_A9');
      connected();
      requireState(seq === revision && accepting(round) && (!first || validConfig(c) && validRound(round,id)));
      return {round,c,u};
    }
    async function reserve() {
      const {round,c,u} = await checkStake();
      checked = () => validConfig(c) && validRound(round,id) && accepting(round);
      try {
        order = await client.post(stakePath, { walletAddress:wallet, roundId:id, cardIds:ids });
        connected();
        requireState(orderId.test(order?.intentId) && order.status === 'PENDING' && order.cardVerified === false &&
          order.walletKey === wallet && address(order.walletAddress) === wallet && order.roundId === id &&
          Array.isArray(order.cardIds) && order.cardIds.length === ids.length && ids.every((v,i) => v === order.cardIds[i]) &&
          order.requiredStakeA9Raw === String(value) && order.totalFaceRaw === String(value) &&
          order.stakeQueryId === BigInt('0x' + order.intentId.slice(4)).toString() &&
          Number.isSafeInteger(order.expiresAt) && order.expiresAt > stakeNow() + 30 && accepting(round) && seq === revision &&
          (!first || checked()));
        const prepared = await client.post(stakePath + '/' + order.intentId + '/signing-prepare',{walletAddress:wallet});
        connected();
        requireState(seq === revision && prepared?.intentId === order.intentId && prepared.prepared === true &&
          prepared.expiresAt === order.expiresAt && accepting(round) && (!first || checked()));
        const transaction = buildV15StakeTx({ userJettonWallet:u.jettonWallet, userAddress:wallet, roundController:rc,
          amountA9Raw:String(value), queryId:BigInt(order.stakeQueryId), roundId:id, network:'mainnet',
          protocolVersion:'v17.5', stakeCloseAt:round.stakeCloseAt, expiresAt:order.expiresAt, nowSec:stakeNow() });
        validUntil = transaction.validUntil;
        return { action:'stake', refId:order.intentId, queryId:order.stakeQueryId, roundId:id, transaction };
      } finally {
        // A lost response, rejection in the wallet or interrupted tab must
        // leave a path back to the original order without a second transfer.
        if (active() && seq === revision) void refresh();
      }
    }
    if (first) await checkStake();
    return present({
      title:t('确认插卡锁仓','Confirm stake'),
      checkoutAt:clock?.milliseconds,
      rows:[[t('轮次','Round'),String(id)], [t('消耗冲关卡','Cards consumed'),chosen.map(c => c.tier + ' · ' + c.cardId).join(', ')],
        [t('从钱包锁仓','Stake from wallet'),...a9Line(value)],[attached,stakeFee],
        [t('我的 A9 钱包','My A9 wallet'),portfolio.jettonWallet,null,'wallet'],[t('锁仓合约','Stake contract'),config.contracts.roundController],
        [t('未通关','Failed round'), first
          ? t('实际开轮后不足 6 小时入账损失 5%，满 6 小时起损失 10%。卡片不退。',
            'Lose 5% for deposits in the first 6 hours, 10% thereafter. Cards are consumed.')
          : t('按到账时间损失 5% 或 10%','Lose 5% or 10% depending on deposit time')],
        [t('提前解押','Early exit'),t('退还 85%，销毁 15%，本轮不能再参加','85% returned, 15% burned. No re-entry.')]],
      async prepare() {
        requireState(!used && revision === seq && canStake, 'STAKE_NOT_PREPARABLE');
        used = true;
        // The authoritative store also rejects concurrent attempts across
        // devices. Avoid sending a competing request from this browser.
        if (!first) return reserve();
        try {
          if (!navigator.locks) return await reserve();
          return await navigator.locks.request('a9.first.stake',{ifAvailable:true},lock=>{
            requireState(lock,'SIGNING_ORDER_RECHECK_REQUIRED');
            return reserve();
          });
        } catch (error) {
          if (active() && isCurrent() && seq===revision) notice.textContent=feedback(error);
          if (error?.code === 'PILOT_ACCESS_DENIED')
            throw Object.assign(new Error('STAKE_NOT_ELIGIBLE'), {code:'STAKE_NOT_ELIGIBLE'});
          throw error;
        }
      },
      beforeSend:!first ? undefined : () => {
        connected();
        requireState(checked() && validUntil > stakeNow(),'SIGNING_ORDER_RECHECK_REQUIRED');
      },
      async after() {
        let message;
        try { message = await verify(order); }
        catch (err) { message = feedback(err); }
        notice.textContent = message;
        if (active()) await refresh();
        return message;
      },
    });
  }

  function ticketPanel(ticket, unresolved, seq) {
    const n = ticket.roundId;
    const block = panel(roundName(n) + t(' · 锁仓记录',' · Stake record'));
    block.classList.add('stake-ticket');
    block.append(line(t('原锁仓','Original stake'),...amount(ticket.amountRaw)));
    if (ticket.exited === true) return block.append(note(t('已提前解押，本轮不能重复参加。','Exited early. Re-entry is unavailable.')));
    if (ticket.pending !== false || unresolved) return block.append(note(t('正在等网络确认，请勿重复操作。','Waiting for confirmation. Do not repeat the transaction.')));
    if (ticket.exited !== false || ticket.owner !== wallet || ticket.rc !== rc || ticket.protocolVersion !== 'v17.5' ||
        !address(ticket.ticketAddress) || address(ticket.ticketAddress) !== ticket.ticketAddressRaw ||
        !(settled.has(ticket.roundState) || ['STAKING_OPEN','OBSERVING'].includes(ticket.roundState))) {
      return block.append(note(t('锁仓记录还没有确认。','Stake record not yet confirmed.')));
    }
    const exit = n === id && accepting(current) && validRound(current,n) && exitQuote(ticket);
    const claim = claimQuote(ticket);
    const passed = ticket.roundState === 'SUCCEEDED';
    const failed = ticket.roundState === 'FAILED_PERMANENT';
    const unlocking = passed && uint(ticket.lockedRemainingRaw) && BigInt(ticket.lockedRemainingRaw)>0n;
    const label = passed ? t('已通关','Passed') : failed ? t('未通关','Failed') :
      ticket.roundState === 'TECHNICAL_ABORTED' ? t('技术中止','Aborted') :
      ticket.roundState === 'OBSERVING' ? t('冲价期','Price challenge') : t('锁仓期','Staking');
    block.firstElementChild.textContent = roundName(n) + ' · ' + label;
    if (!exit && !settled.has(ticket.roundState)) {
      block.append(note(t('等待本轮结算，暂不可领取或提前解押。','Awaiting settlement. Claims and early exits are unavailable.')));
      return;
    }
    const rows = exit
      ? [[t('返还 85%','85% returned'),...amount(ticket.earlyExitRefundRaw)],[t('销毁 15%','15% burned'),...amount(ticket.earlyExitBurnRaw)]]
      : [[t('可领本金','Claimable principal'),...amount(ticket.claimablePrincipalRaw)],
         [t('可领奖励','Unlocked reward'),...amount(ticket.claimableRewardRaw)],[t('未解锁奖励','Locked reward'),...amount(ticket.lockedRemainingRaw)]];
    if (failed && uint(ticket.burnedPrincipalRaw) && BigInt(ticket.burnedPrincipalRaw)>0n)
      rows.unshift([t('已扣本金','Principal lost'),...amount(ticket.burnedPrincipalRaw)]);
    if (claim) rows.push([t('可领合计','Total available'),...amount(ticket.claimableTotalRaw)]);
    block.append(...rows.map(pair => line(...pair)));
    if (claim) block.lastElementChild.classList.add('stake-total');
    if (!claim && !exit) {
      block.append(note(ticket.claimableTotalRaw!=='0'
        ? t('可领取金额待核对，请稍后刷新。','Claim amount pending verification. Refresh later.')
        : unlocking ? t('剩余奖励逐步解锁，请稍后刷新。','More rewards unlock over time. Refresh later.')
        : t('当前无可领取金额，到账请查钱包。','Nothing to claim right now. Check your wallet for receipts.')));
      return;
    }
    if (!canSign) return;
    const title = exit ? t('提前解押','Exit early') : t('普通领取','Claim unlocked A9');
    const warning = exit ? t('卡片不退，解押后本轮不能再参加。','Cards are not returned. You cannot rejoin this round.')
      : unlocking
        ? t('剩余奖励逐步解锁，到账请查钱包。','Remaining rewards unlock over time. Check your wallet for receipt.')
        : t('领取后请在钱包核对到账。','Check your wallet after claiming.');
    block.append(note(warning));
    block.append(button(title, () => {
      let used = false, checked;
      return present({
        title, rows:[[t('轮次','Round'),String(n)], ...rows, [attached,exit ? '0.34 GRAM' : '0.22 GRAM'],
          [t('锁仓记录合约','Stake record contract'),ticket.ticketAddress],[t('须知','Note'),warning]],
        existing:true,
        checkoutAt:clock?.milliseconds,
        async prepare() {
          requireState(!used && seq === revision, 'SIGNING_INTENT_INVALID');
          used = true;
          const { round, c, u } = await recheck(n);
          const state = u.tickets[0];
          const expected = await pinnedTicketAddress({ owner:wallet, rc, roundId:n });
          connected();
          requireState(seq === revision && u.tickets.length === 1 && state?.owner === wallet && state.rc === rc &&
            state.protocolVersion === 'v17.5' && state.ticketAddressRaw === expected && address(state.ticketAddress) === expected &&
            state.ticketAddress === ticket.ticketAddress && state.amountRaw === ticket.amountRaw &&
            state.principalDone === ticket.principalDone && state.rewardClaimedRaw === ticket.rewardClaimedRaw &&
            state.pending === false && state.exited === false && state.roundState === round.state &&
            (exit ? accepting(round) && round.stakeCloseAt === current.stakeCloseAt &&
              (!first || round.stakeOpenAt === current.stakeOpenAt) && exitQuote(state) :
              claimQuote(state) && round.pendingDeposits === 0 && state.claimablePrincipalRaw === ticket.claimablePrincipalRaw &&
              BigInt(state.claimableRewardRaw) >= BigInt(ticket.claimableRewardRaw)));
          const queryId = (crypto.getRandomValues(new BigUint64Array(1))[0] || 1n).toString();
          const transaction = (exit ? buildV17EarlyExitTx : buildV175ClaimTx)(state.ticketAddress, BigInt(queryId),
            { network:'mainnet', nowSec:stakeNow(), stakeCloseAt:round.stakeCloseAt });
          checked = () => validConfig(c) && validRound(round,n) && (!exit || accepting(round)) && transaction.validUntil > stakeNow();
          if (first) requireState(checked(), 'SIGNING_ORDER_RECHECK_REQUIRED');
          return { action:exit ? 'early_exit' : 'claim', refId:expected, roundId:n, queryId, transaction };
        },
        beforeSend:!first ? undefined : () => {
          connected();
          requireState(seq === revision && checked(), 'SIGNING_ORDER_RECHECK_REQUIRED');
        },
        async after() {
          connected();
          const status = t('请核对锁仓记录和钱包收款记录。','Check your stake record and wallet receipt.');
          notice.textContent = t('已提交到钱包。','Submitted to wallet. ')+status;
          await refresh(Math.min(id,n + 7));
          return status;
        },
      });
    }, !exit));
  }
  await refresh();
}
