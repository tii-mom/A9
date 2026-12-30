import {realmAttr} from '../js/realm-art.js';
import {isBlind,blindLabel} from '../js/blind-box.js';
import {cardFace, icon} from '../js/primitives.js';
import {scale,raw,a9Markup} from '../js/money.js';
import {detailButton} from './dashboard.js';
import {html} from '../js/live-market.js';

// These are rule illustrations, never wallet balances or the user's inventory.
const faces = [100n,1000n,10000n,100000n,1000000n];
export const face = tier => {
  const i = Number(tier.slice(1)) - 1;
  return /^T[1-5]$/.test(tier) ? cardFace(tier,faces[i]*scale) : '';
};

export function walletArt(team) {
  return team
    ? '<picture><source type="image/avif" srcset="foil/crest.avif"><img class="crest" alt="" src="foil/crest.webp"></picture>'
    : '<picture><source type="image/avif" srcset="foil/mint.avif"><img class="mint" alt="" src="foil/mint.webp"></picture>';
}

// Display only. Aggregate the returned successful tickets by A9 amount,
// including past claims. Never infer release progress from time or the 20% rule.
export function rewardProgress(user) {
  if (user?.ticketsAvailable !== true || !Array.isArray(user.tickets)) return null;
  let unlocked = 0n, total = 0n;
  for (const ticket of user.tickets) {
    if (typeof ticket?.roundState !== 'string') return null;
    if (ticket.roundState !== 'SUCCEEDED' || ticket.exited) continue;
    const parts = [ticket.rewardClaimedRaw, ticket.claimableRewardRaw, ticket.lockedRemainingRaw];
    if (ticket.pending || !parts.every(n=>typeof n==='string' && /^(0|[1-9]\d{0,36})$/.test(n))) return null;
    const [received, ready, locked] = parts.map(BigInt);
    unlocked += received + ready;
    total += received + ready + locked;
  }
  return total ? Number(unlocked * 100n / total) : null;
}

export function rewardDial(t, progress) {
  const value = progress == null ? '—' : progress+'%';
  return `<div class="dial member-dial">
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="41" pathLength="100" stroke-dasharray="1.6 .4"/>
      <circle cx="50" cy="50" r="41" pathLength="100" stroke-dasharray="${progress??0} 100"/>
    </svg><b>${value}</b><span>${t('奖金解锁','Unlocked')}</span></div>`;
}

// The Vault keeps a snapshot between refreshes. Keep the server tile counts
// separate from the strict per-card breakdown used by the detail sheet.
export function vaultInventory({cards,summaryByTier,newbieClaimed,newbieQuota}) {
  const breakdown = new Map(faces.map((_,i)=>['T'+(i+1),{tradable:0,bound:0}]));
  for (const card of cards) {
    if (card.status !== 'OWNED') continue;
    const counts = breakdown.get(card.tier);
    if (!counts) continue;
    if (card.tradable === true) counts.tradable++;
    if (card.tradable === false) counts.bound++;
  }
  return {summaryByTier,newbieClaimed,newbieQuota,breakdown};
}

// The five tiers stay in a fixed order. Refresh only the faces whose count
// changed, keeping the buttons alive for keyboard and dialog focus return.
export function inventoryTiles(t, summary, buttons) {
  return faces.map((limit,i)=>{
    const tier = 'T'+(i+1);
    const n = summary?.[tier]?.owned;
    const known = Number.isSafeInteger(n) && n>=0;
    const count = !known ? t('待核实','Unknown') : n ? t('持有','Owned')+' × '+n : t('未持有','None');
    const label=tier+' · '+count;
    const tile=buttons?.length===faces.length && buttons[i];
    if (tile && tile.getAttribute('aria-label')===label) return '';
    const layers = known ? Math.min(3, Math.max(0,n-1)) : 0;
    const content=`<span class="preview-card${n && known?'':' dim'}" data-layers="${layers}">
        ${'<i aria-hidden="true"></i>'.repeat(layers)}${face(tier)}
      </span>
      <span class="owned-count">${known?'×'+n:'—'}</span>
      <span class="tier-detail">${t('单卡额度','Per card')} · ${a9Markup(limit*scale)} A9</span>`;
    if (tile) {
      tile.setAttribute('aria-label',label);
      tile.innerHTML=content;
      return '';
    }
    return `<button type="button" class="member-tier collectible panel" data-tier="${tier}" aria-haspopup="dialog" aria-label="${label}">${content}</button>`;
  }).join('');
}

function vaultGuide(t) {
  return `<section class="panel guide-unlock">
    <h2>${icon('timer')}${t('奖金解锁规则','Reward schedule')}</h2>
    <div class="unlock-rule"><div><strong>20%</strong>${t('通关结算后可领','At settlement')}</div>
      <div><strong>80%</strong>${t('14 天逐秒解锁','Over 14 days')}</div></div>
    <p>${t('本金另计，通关后可与首笔奖金一起领取。','On a pass, claim your principal with the first reward payment.')}</p>
  </section>
  <section class="guide-tiers"><div class="between"><h2>${t('卡片图鉴 · 非持仓','Card guide')}</h2>
    <a class="inline" href="#/market">${t('秘境商城','Realms')} ${icon('chevronRight',16)}</a></div>
    <div class="tier-gallery">${faces.map((value,i)=>`<div class="panel">${face('T'+(i+1))}</div>`).join('')}</div>
    <p>${t('卡面数字是锁仓额度，本金需自备。每轮最多用 3 张卡。','Each card shows how much A9 to lock. Use up to 3 per round and supply the A9 yourself.')}</p>
  </section>`;
}

function teamGuide(t) {
  const steps = [
    ['link',t('分享邀请链接','Share your invite'),t('连接钱包后可复制专属链接或邀请码。','Connect to copy your link or invite code.')],
    ['timer',t('先绑定，再锁仓','Link before staking'),t('好友最迟要在锁仓到账的那一秒绑定邀请，以合约时间为准。晚了就不补发这笔奖励。','Your friend must link the invite by the second their stake reaches the contract. Later links only count for future stakes.')],
    ['cards',t('通关后查看奖励','Check rewards after a pass'),t('满足条件后，奖励的冲关卡会发到金库。卡片数量有限。','If you qualify, cards go to your Vault. The number of cards is limited.')]
  ];
  return `<section class="panel guide-invite"><h2>${t('邀请规则','How invites work')}</h2>
    ${steps.map(([key,title,copy])=>`<div>${icon(key)}<div><strong>${title}</strong><p>${copy}</p></div></div>`).join('')}</section>`;
}

export function privateView(t, team, connected) {
  const title = team ? connected ? t('我的战队','My squad') : t('战队','Squad')
    : connected ? t('我的金库','My vault') : t('金库','Vault');
  const back = team ? `<a href="#/round" class="circle" aria-label="${t('返回冲关','Back to Quest')}">${icon('arrowLeft')}</a>` : '';
  const link = team ? ['rewards','vault',t('金库','Vault')] : ['team','team',t('战队','Squad')];
  const content = connected ? '' : `<section class="panel guest-card ${team?'squad-funds':'funds'}">
      ${walletArt(team)}
      <h2>${icon(team?'team':'wallet',22)} ${team?t('战队与邀请','Squad and invites'):t('钱包资产','Wallet assets')}</h2>
      <strong>${team?t('邀请好友一起冲关','Quest with friends'):t('连接后查看资产','View my assets')}</strong>
      <p>${team?t('连接后查看成员、邀请记录和绑定状态。','Connect to see members, referrals and link status.'):t('余额、卡片、秘境和订单都在这里。','Connect to see your balance, cards, unopened realms and orders.')}</p>
      <button class="btn primary" data-connect>${icon('wallet',18)} ${t('连接钱包','Connect wallet')}</button>
    </section>${team?teamGuide(t):vaultGuide(t)}`;
  return `<div class="page-head"><div class="title">${back}<h1>${title}</h1></div>
    <a class="inline" href="#/${link[0]}">${icon(link[1],18)} ${link[2]}</a></div>
    <div class="tx-list tx-private ${team?'tx-squad':'tx-vault'} ${connected?'tx-member':'tx-guest'}">${content}</div>`;
}

export function marketTools(t) {
  return `<div class="m-wallet"><a href="#/rewards?view=orders" class="m-balance" aria-label="${t('秘境订单','Realm orders')}">${icon('receipt',20)}</a></div>`;
}

let atlas;
export function decodeChests() {
  if(!atlas){
    const image=new Image();
    image.src='chests/cases.avif';
    atlas=image.decode().catch(()=>{
      image.src='chests/cases.webp';
      return image.decode();
    }).then(()=>image).catch(()=>{atlas=null;});
  }
  return atlas;
}

// All text below is validated by public-data.catalog. Reuse the canonical
// chest action so that the same quote and ordering checks always run.
export function catalogSummary(skus,t) {
  return `<div class="chest-info">${skus.map(sku=>`<button data-chest="${html(sku.skuId)}" data-metal="${html(sku.tier)}">
    <span class="m-chest-art"${realmAttr(sku.skuId)} data-metal="${html(sku.tier)}"></span>
    <span><strong>${html(t(sku.zh,sku.en))}</strong><small>${html(isBlind(sku)?blindLabel(sku,t):t(sku.guaranteedCardsZh,sku.guaranteedCardsEn) || t('赠卡待核实','Cards unverified'))}</small><small>${isBlind(sku)?t('单个应付 ','One incl. fee '):''}${html(raw(sku.totalPayNano))} GRAM</small></span>
    <span><strong>${isBlind(sku)?t('保底 ','Min '):''}${a9Markup(sku.baseA9Raw)} A9</strong>${isBlind(sku)?`<small>${t('最高 ','Max ')}${a9Markup(sku.maxA9Raw)} A9</small>`:''}</span>${icon('chevronRight',15)}</button>`).join('')}</div>`;
}

export function mountCatalog(app, t, skus) {
  const page = app.querySelector('.m-live');
  if (!page) return;
  page.classList.add('m-phone');
  const grid = page.querySelector('.m-grid');
  if (!grid) return;
  const blind=skus.some(isBlind);
  grid.insertAdjacentHTML('afterend',detailButton('chest-info','bag',blind?t('秘境详情','Details'):t('宝箱详情','Chest details')));
  if(!blind) void decodeChests();
  const includes=(s,tier)=>s?.blindRewards?.some(r=>r.cards.some(c=>c.tier===tier)) || s?.guaranteedCardsZh?.includes(tier);
  const tiers = ['T1','T2','T3','T4','T5'].filter(tier=>skus.some(s=>includes(s,tier)));
  if (!tiers.length) return;
  const filters = document.createElement('div');
  filters.className='catalog-filter';
  filters.setAttribute('role','group');
  filters.setAttribute('aria-label',blind?t('按可能开出的卡筛选','Filter by possible card'):t('按赠卡筛选','Filter by included card'));
  for (const tier of ['',...tiers]) {
    const button=document.createElement('button');
    button.textContent=tier || t('全部','All');
    button.setAttribute('aria-pressed',String(!tier));
    button.onclick=()=>{
      for (const choice of filters.children) choice.setAttribute('aria-pressed',String(choice===button));
      for (const card of grid.children) {
        const sku=skus.find(s=>s.skuId===(card.dataset.sku || card.dataset.chest));
        card.hidden=!!tier && !includes(sku,tier);
      }
    };
    filters.append(button);
  }
  page.querySelector('.m-caption').prepend(filters);
}

// Referral rewards and guaranteed buyer cards come from different ledgers.
export function referralDrops(config, skuId) {
  const cards = config?.questCards;
  const items = cards?.chestReferralDrops?.[skuId];
  if (!cards?.enabled || !Array.isArray(items) || !items.length ||
      !items.every(item => typeof item?.tier === 'string' && /^T[1-5]$/.test(item.tier) &&
        Number.isSafeInteger(item.count) && item.count > 0)) return '';
  return items.map(({tier,count})=>tier+' × '+count).join(' + ');
}

export function newbieOffer(mine, config) {
  const q = mine?.newbieQuota;
  const n = q?.perUserCount ?? config?.questCards?.newbieFreeCount;
  return mine?.newbieClaimed === false && q?.claimable === true && q.exhausted !== true &&
    config?.questCards?.enabled !== false && (q.tier == null || q.tier === 'T1') &&
    (q.channel == null || q.channel === 'NEWBIE_FREE') && Number.isSafeInteger(n) && n > 0 &&
    (q.remainingCount == null || Number.isSafeInteger(q.remainingCount) && q.remainingCount >= n) &&
    (q.remainingClaims == null || Number.isSafeInteger(q.remainingClaims) && q.remainingClaims > 0) ? n : 0;
}
