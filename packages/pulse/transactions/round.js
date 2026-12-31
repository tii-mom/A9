import * as accountUI from './account-ui.js';
import { V175_CODE } from '../../../backend/src/v175/constants.mjs';
import { pinnedTicketAddress, pinnedWalletAddress } from '../../../backend/src/v175/address.mjs';
import { parseTonAddress, normalizeTonAddress } from '../../../backend/src/ton-address.mjs';
import { buildV15StakeTx, buildV17EarlyExitTx, buildV175ClaimTx } from '../../../backend/src/vendor/v15-tx.js';

const now = () => Math.floor(Date.now() / 1000);
const uint = value => typeof value === 'string' && /^(0|[1-9]\d{0,36})$/.test(value);
const fresh = (at, ttl) => Number.isSafeInteger(at) && at <= Date.now() + 5000 && Date.now() - at < ttl;
const settled = new Set(['SUCCEEDED','FAILED_PERMANENT','TECHNICAL_ABORTED']);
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

function windowOpen(round) {
  return round?.state === 'STAKING_OPEN' && Number.isSafeInteger(round.stakeOpenAt) &&
    Number.isSafeInteger(round.stakeCloseAt) && round.stakeOpenAt > 0 &&
    round.stakeOpenAt <= now() && round.stakeCloseAt > now() + 30 && round.stakeCloseAt <= 0xffffffff;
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
export async function renderRoundView({ host, t, client, config, rounds, wallet, canPay, present, onMine }, ui) {
  const {a9Line,cardFace,element,billRow:line,note,transactionList,reference,failureNotice}=ui;
  const amount = value => uint(value) ? a9Line(value) : ['—'];
  const notice = note('');
  notice.setAttribute('role','status');
  const {root,active,button} = transactionList(host,'tx-list stake-list',feedback,notice);
  const connected = () => requireState(active() && wallet && address(wallet) === wallet, 'WALLET_CHANGED');
  if (!wallet || address(wallet) !== wallet) {
    root.append(note(t('连接钱包查看冲关卡和锁仓记录。','Connect to see cards and stakes.')));
    return;
  }
  const id = config?.poolState?.currentRoundId;
  const rc = address(config?.contracts?.roundController);
  const master = address(config?.contracts?.jettonMaster);
  const current = Array.isArray(rounds) ? rounds.at(-1) : null;
  const userPath = '/api/user/' + encodeURIComponent(wallet);
  const cards = config?.questCards;
  const roundName = n => t('第 ' + n + ' 轮','Round ' + n);
  const attached = t('随交易附带，另付网络费','Attached, plus network fees');
  const retry = t('请查看原订单，不要重复签名。','Check the original order. Do not sign again.');
  const viewOnly = t('现在只能查看锁仓记录、核对原订单。','You can only view your stake records and check existing orders.');
  const validConfig = c => c?.network === 'mainnet' && c.protocolVersion === 'v17.5' && c.stakeProtocolVersion === 'v17.5' &&
    c.poolState?.dataAvailable === true && c.poolState.currentRoundId === id && Number.isInteger(id) && id > 0 &&
    c.contracts?.stakingEnabled === true && rc && master && address(c.contracts.roundController) === rc &&
    address(c.contracts.jettonMaster) === master && new Set([wallet, rc, master]).size === 3 &&
    Object.entries(V175_CODE).every(([key, hash]) => c.contractCodeHashes?.[key] === hash) &&
    c.isDemo !== true && c.mode !== 'demo' && fresh(c.syncedAt, 60000);
  const validRound = (r, n) => r?.roundId === n && r.protocolVersion === 'v17.5' && r.network === 'mainnet' &&
    address(r.controller) === rc && r.isDemo !== true && r.chainReadStale === false && !r.snapshotStale &&
    Number.isSafeInteger(r.pendingDeposits) && r.pendingDeposits >= 0 &&
    fresh(r.chainReadAt, settled.has(r.state) ? 60000 : 15000);
  const allowStake = c => c.questCards?.enabled === true && c.questCards.stakeEnabled === true &&
    c.questCards.maxSlotsPerRound === 3 && c.questCards.maxNewbieSlotsPerRound === 1;
  const validUser = u => u?.privateDataVisible === true && address(u.walletAddress) === wallet &&
    u.protocolVersion === 'v17.5' && u.ticketsAvailable === true && Array.isArray(u.tickets) &&
    u.ticketRange?.currentRoundId === id;
  const validWallet = u => u?.balanceAvailable === true && uint(u.a9BalanceRaw) && address(u.jettonWallet);
  const ticketQuery = (from,to) => userPath + '?fromRound=' + from + '&toRound=' + to;
  const canSign = validConfig(config);
  const canStake = canPay === true && canSign;

  function panel(title) {
    const block = element('section','panel tx-block');
    block.append(element('h3','',title));
    root.append(block);
    return block;
  }

  function feedback(error) {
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
    const [mine, user] = await Promise.allSettled([
      client.get('/api/cards/mine'), unopened ? null : client.get(validId ? ticketQuery(from, to)+'&view=tickets' : userPath+'?view=tickets'),
    ]);
    if (!active() || seq !== revision) return;
    const data = mine.value, portfolio = user.value;
    onMine?.(data);
    root.replaceChildren(notice);
    const heading = element('div','between');
    heading.append(element('h3','',t('我的锁仓','My stakes')), button(t('刷新状态','Refresh'), () => refresh(to)));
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
    const busy = orders?.some(o => o?.roundId === id) || tickets.some(ticket => ticket?.roundId === id);
    if (to === id && !busy && orders && Array.isArray(data.cards)) {
      if (canStake && allowStake(config) && validRound(current,id) && windowOpen(current) && validWallet(portfolio)) {
        picker(data.cards, portfolio);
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
    const [c, round] = await Promise.all([client.get('/api/config'), client.get('/api/rounds/' + n)]);
    connected();
    requireState(validConfig(c) && validRound(round,n));
    const u = await client.get(ticketQuery(n,n)+'&fresh=1');
    connected();
    requireState(validUser(u) && u.ticketRange.fromRound === n && u.ticketRange.toRound === n &&
      u.tickets.every(ticket => ticket?.roundId === n));
    return { c, round, u };
  }

  function picker(items, portfolio) {
    const block = panel(roundName(id) + t(' · 插卡锁仓',' · Stake with cards'));
    block.classList.add('stake-picker');
    // Zero is the empty option. Keep just the fields needed to review the
    // stake. The API's full inventory can be released when this read ends.
    const choices = [null], starters = [], seen = new Set(), amounts = new Map();
    const options = document.createDocumentFragment();
    options.append(new Option(t('未选卡','No card'),''));
    for (const c of items) {
      if (c?.status !== 'OWNED' || c.ownerUserId !== wallet || (c.ownerWalletKey && c.ownerWalletKey !== wallet)) continue;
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
      choices.push({cardId:key,tier,faceValueRaw,free});
      if (!amounts.has(tier)) amounts.set(tier,amount(faceValueRaw));
      const [text,exact]=amounts.get(tier);
      const option=new Option((free ? t('新人 ','Starter ') : '')+tier+' · '+text+' · '+key.slice(-6),key);
      option.title=exact;
      options.append(option);
    }
    block.append(line(t('钱包可用','Available'),...amount(portfolio.a9BalanceRaw)));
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
    const submit = button(t('核对锁仓','Review stake'), () => reviewStake(selected(),portfolio), true);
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
      const value = chosen.reduce((sum,c) => sum + BigInt(c.faceValueRaw),0n);
      total.firstElementChild.textContent = t('锁仓合计','Total stake') + ' · ' + chosen.length + '/3';
      [total.lastElementChild.textContent,total.lastElementChild.title]=a9Line(value);
      const short = value - BigInt(portfolio.a9BalanceRaw);
      info.replaceChildren();
      if (!windowOpen(current)) {
        info.textContent=t('已停止接受锁仓，请刷新本轮状态。','Staking has closed. Refresh to check this round.');
      } else if (short>0n) {
        const [text,exact]=a9Line(short);
        const gap=element('strong','',t('还差 ','Short by ')+text);
        gap.title=exact;
        const link=element('a','inline',t('去秘境商城补齐 ↗','Get A9 in the shop ↗'));
        link.href='#/market';
        info.append(gap,link);
      }
      submit.disabled = !chosen.length || short > 0n || !windowOpen(current);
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
    block.append(total,line(attached,'0.30 GRAM'),info,submit);
    update();
  }

  function reviewStake(chosen, portfolio) {
    const ids = chosen.map(c => c.cardId);
    const value = chosen.reduce((sum,c) => sum + BigInt(c.faceValueRaw),0n);
    requireState(windowOpen(current) && ids.length > 0 && ids.length <= 3 && new Set(ids).size === ids.length &&
      chosen.filter(c => c.free).length <= 1 && value <= BigInt(portfolio.a9BalanceRaw));
    let order, used = false;
    const seq = revision;
    return present({
      title:t('确认插卡锁仓','Confirm stake'),
      rows:[[t('轮次','Round'),String(id)], [t('消耗冲关卡','Cards consumed'),chosen.map(c => c.tier + ' · ' + c.cardId).join(', ')],
        [t('从钱包锁仓','Stake from wallet'),...a9Line(value)],[attached,'0.30 GRAM'],
        [t('我的 A9 钱包','My A9 wallet'),portfolio.jettonWallet,null,'wallet'],[t('锁仓合约','Stake contract'),config.contracts.roundController],
        [t('未通关','Failed round'), t('按到账时间损失 5% 或 10%','Lose 5% or 10% depending on deposit time')],
        [t('提前解押','Early exit'),t('退还 85%，销毁 15%，本轮不能再参加','85% returned, 15% burned. No re-entry.')]],
      async prepare() {
        requireState(!used && revision === seq && canStake, 'STAKE_NOT_PREPARABLE');
        used = true;
        const { c, round, u } = await recheck(id);
        requireState(allowStake(c) && windowOpen(round) && round.stakeCloseAt === current.stakeCloseAt &&
          !u.tickets.length && validWallet(u) && u.jettonWallet === portfolio.jettonWallet &&
          address(u.jettonWallet) === await pinnedWalletAddress({ owner:wallet, jettonMaster:master }) &&
          chosen.every(card => c.questCards.tiers?.[card.tier]?.faceValueRaw === card.faceValueRaw));
        requireState(BigInt(u.a9BalanceRaw) >= value, 'INSUFFICIENT_A9');
        connected();
        requireState(seq === revision);
        try {
          order = await client.post(stakePath, { walletAddress:wallet, roundId:id, cardIds:ids });
          connected();
          requireState(orderId.test(order?.intentId) && order.status === 'PENDING' && order.cardVerified === false &&
            order.walletKey === wallet && address(order.walletAddress) === wallet && order.roundId === id &&
            order.cardIds?.length === ids.length && ids.every((v,i) => v === order.cardIds[i]) &&
            order.requiredStakeA9Raw === String(value) && order.totalFaceRaw === String(value) &&
            order.stakeQueryId === BigInt('0x' + order.intentId.slice(4)).toString() &&
            Number.isSafeInteger(order.expiresAt) && order.expiresAt > now() + 30 && windowOpen(round) && seq === revision);
          const prepared = await client.post(stakePath + '/' + order.intentId + '/signing-prepare',{walletAddress:wallet});
          connected();
          requireState(seq === revision && prepared?.intentId === order.intentId && prepared.prepared === true &&
            prepared.expiresAt === order.expiresAt && windowOpen(round));
          const transaction = buildV15StakeTx({ userJettonWallet:u.jettonWallet, userAddress:wallet, roundController:rc,
            amountA9Raw:String(value), queryId:BigInt(order.stakeQueryId), roundId:id, network:'mainnet',
            protocolVersion:'v17.5', stakeCloseAt:round.stakeCloseAt, expiresAt:order.expiresAt, nowSec:now() });
          return { action:'stake', refId:order.intentId, queryId:order.stakeQueryId, roundId:id, transaction };
        } finally {
          // A lost response, rejection in the wallet or interrupted tab must
          // leave a path back to the original order without a second transfer.
          if (active() && seq === revision) void refresh();
        }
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
    const exit = n === id && windowOpen(current) && validRound(current,n) && exitQuote(ticket);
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
      let used = false;
      return present({
        title, rows:[[t('轮次','Round'),String(n)], ...rows, [attached,exit ? '0.34 GRAM' : '0.22 GRAM'],
          [t('锁仓记录合约','Stake record contract'),ticket.ticketAddress],[t('须知','Note'),warning]],
        existing:true,
        async prepare() {
          requireState(!used && seq === revision, 'SIGNING_INTENT_INVALID');
          used = true;
          const { round, u } = await recheck(n);
          const state = u.tickets[0];
          const expected = await pinnedTicketAddress({ owner:wallet, rc, roundId:n });
          connected();
          requireState(seq === revision && u.tickets.length === 1 && state?.owner === wallet && state.rc === rc &&
            state.protocolVersion === 'v17.5' && state.ticketAddressRaw === expected && address(state.ticketAddress) === expected &&
            state.ticketAddress === ticket.ticketAddress && state.amountRaw === ticket.amountRaw &&
            state.principalDone === ticket.principalDone && state.rewardClaimedRaw === ticket.rewardClaimedRaw &&
            state.pending === false && state.exited === false && state.roundState === round.state &&
            (exit ? windowOpen(round) && round.stakeCloseAt === current.stakeCloseAt && exitQuote(state) :
              claimQuote(state) && round.pendingDeposits === 0 && state.claimablePrincipalRaw === ticket.claimablePrincipalRaw &&
              BigInt(state.claimableRewardRaw) >= BigInt(ticket.claimableRewardRaw)));
          const queryId = (crypto.getRandomValues(new BigUint64Array(1))[0] || 1n).toString();
          const transaction = (exit ? buildV17EarlyExitTx : buildV175ClaimTx)(state.ticketAddress, BigInt(queryId),
            { network:'mainnet', nowSec:now(), stakeCloseAt:round.stakeCloseAt });
          return { action:exit ? 'early_exit' : 'claim', refId:expected, roundId:n, queryId, transaction };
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
