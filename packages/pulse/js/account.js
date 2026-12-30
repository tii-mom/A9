import {clean} from './joint.js';
import { demoQuestCardsMine } from './demo-data.js';
import css from './account.css';
import {overview, fullAmount, raw} from './money.js';
import { estimate, num, state, t, icon, card, ticket, certificates, available, roundName,
  balance, tiers, face, validFace, unlockProgress, phoneLayout, infoButton, openModal } from './ui.js';

const sheet=document.createElement('style');
sheet.textContent=css;
document.head.append(sheet);

const claimAction=b=>b.canClaim?t('核对本次领取','Review claim'):
  b.lockedRemainingRaw!=='0'?t('待解锁','Vesting'):t('已领取','Claimed');

function vaultMessage(bill) {
  const hasPass=state.certificates.length>0;
  const title=bill?roundName(bill.roundId)+' · '+t('领取处理中','Claim pending'):t('暂无可领 A9','No A9 to claim');
  const hint=bill?t('钱包到账情况待确认，请勿重复申请。','Wallet receipt unverified. Do not submit again.'):
    hasPass?(phoneLayout()?t('点金库详情查看每轮记录。','See each pass in Vault details.'):
      t('在下方「冲关记录」查看本轮锁仓。','Check your passes below for each round’s status.')):
      t('冲关结算后，在这里查看可领金额。','See what you can claim after settlement.');
  return `<section class="panel vault-message">${icon(bill?'clock':'receipt',28)}
    <h2>${title}</h2><p>${hint}</p>
    ${bill?`<button class="btn" data-action="details" data-ticket="${bill.ticketAddress}">${t('查看记录','View pass')}${icon('chevronRight',16)}</button>`:
    `<a class="btn" href="#/round">${t('查看冲关','View quest')}${icon('chevronRight',16)}</a>`}</section>`;
}

function vaultTools(){
  const {starter:g,newbie,sealed}=state.shared;
  const target=!newbie||g.canClaim?'/#me':'#/market?tab=trade&view=sell';
  const next=!newbie?t('领 20 张卡','Get 20 cards'):g.canClaim?t('去 T9 领取','Claim in T9'):
    !g.eligible?t('查看门槛','Trade rules'):t('交易新人卡','Trade');
  const note=t(`${g.listed} 张寄售中`,`${g.listed} listed`);
  return `<div role="group" class="vault-tools" aria-label="${t('我的物品','My items')}">
      <a class="starter-vault" href="${target}">${icon('cards',21)}
        <span><strong>${!newbie?t('新人 T1 待领','Starter cards ready'):t(`新人 T1 · ${g.owned} 张可用`,`Starter T1 · ${g.owned} available`)}</strong>
        <small>${!newbie||!g.eligible?t('交易需 100 A9 可用余额','Trade with 100 available A9'):note}</small></span>
        <b>${next}${icon('chevronRight',16)}</b>
      </a>
      <a class="vault-shortcut" href="#/rewards?view=boxes">${icon('bag',21)}
        <span><strong>${t('我的秘境','My realms')}</strong><small>${sealed?t(`${sealed} 个待开启`,`${sealed} sealed`):t('暂无待开启秘境','No sealed realms')}</small></span>
        <b>${sealed?t('选一个','Select'):t('查看','View')}${icon('chevronRight',16)}</b>
      </a>
    </div>${g.history?.length?`<details class="a9-receipts"><summary>${t('T9 到账回执','T9 receipts')} · ${g.history.length}</summary>
    ${g.history.map(x=>`<div><span>${t('第 '+x.round+' 轮','Round '+x.round)} · ${x.kind==='starter'?t('起步奖','Starter'):t('红包','Gift')}</span><strong data-private>+${clean(x.amount)} A9 ${clean(x.card||'')}</strong><small data-private>${clean(x.receipt)}</small></div>`).join('')}</details>`:''}`;
}

export function vault() {
  const bill = ticket();
  const funds=overview(available());
  const {summaryByTier:cards} = demoQuestCardsMine();
  const count=tiers.reduce((n,tier)=>n+cards[tier].owned,0);
  const vesting = bill && bill.totalRewardRaw!=='0';
  const progress = vesting && unlockProgress(bill);
  const caption = vesting ? t('奖金分 14 天解锁','14-day vesting') :
    bill?.roundState==='FAILED_PERMANENT'?t('未通关 · 退回部分本金','Failed · Partial refund'):
    bill?.roundState==='TECHNICAL_ABORTED'?t('技术中止 · 退回本金','Aborted · Principal refund'):t('通关 · 无奖金','Passed · No reward');
  return `<div class="page-head"><h1>${t('我的金库','My vault')}</h1>
    <button class="btn" data-action="records" aria-haspopup="dialog">${icon('history')}${t('资产记录','Records')}</button></div>
    ${state.vaultExample?`<p class="vault-sample">${phoneLayout()?
      t('独立金库样本，轮次与战报无关。','Vault sample · separate from past rounds.'):
      t('独立金库样本，轮次与往期战报无关。','Standalone vault example. Rounds are separate from past reports.')}</p>`:''}
    ${state.shared.standalone?'':`<div class="joint-strip vault-identity"><a href="/#me">${face(state.settings.pulseAvatar,24)}${clean(state.shared.name)} <span>${clean(state.shared.account)}</span></a><a href="${state.shared.team?'#/team':'/#team'}">${icon('team',17)}${clean(state.shared.team?.name||t('加入战队','Join a squad'))}${icon('chevronRight',14)}</a></div>`}
    ${state.shared.standalone?'':vaultTools()}
    <div class="dashboard vault">
      <section class="panel funds" data-size="${size(funds.whole)}">
        <div class="funds-top">
          <div class="between"><h2>${t('可用余额','Available balance')}</h2>
            <button data-action="privacy" class="privacy" aria-label="${t('隐藏余额','Hide balances')}" aria-pressed="false">${icon('eye',20)}</button></div>
          <picture><source type="image/avif" srcset="foil/mint.avif"><img class="mint" src="./foil/mint.webp" alt="" width="348" height="395"></picture>
          <button class="amount inspect-amount" data-action="precision" data-key="funds" aria-haspopup="dialog">
            <span class="funds-figure"><span class="balance-number" data-private></span> <em>A9</em>${icon('chevronRight',16)}</span>
            <span class="valuation"><span data-private></span><span>${t('模拟估值','Demo estimate')}</span></span>
          </button>
        </div>
        <small class="joint-exact" data-private>${t('完整余额','Exact balance')} · ${raw(available())} A9</small>
        <div class="between wallet-line"><b>${icon('wallet',18)}<span data-private>${overview(balance()).text}</span> GRAM</b><span class="address" data-private>${state.user.shortAddress}</span></div>
      </section>
      ${!bill || bill.pending ? vaultMessage(bill) : `<section class="panel claim vesting" data-ticket="${bill.ticketAddress}">
        <div class="vesting-top">
          <div><h2>${state.certificates.length>1?t('本笔可领','Claimable on this pass'):t('待领取 · 未计入余额','Claimable now')}</h2>
          <button class="amount inspect-amount reward-amount" data-action="precision" data-key="rewards" aria-live="off" aria-haspopup="dialog"><span class="reward-number" data-private></span> <em>A9</em>${icon('chevronRight',16)}</button>
          <span class="claim-caption">${roundName(bill.roundId)} · ${caption}</span></div>
          ${vesting?`<button class="dial" data-action="vesting" aria-haspopup="dialog" aria-label="${t('奖金解锁进度','Rewards unlocked')} · ${progress.text}">
            <svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="41"/><circle cx="50" cy="50" r="41" pathLength="100" stroke-dasharray="${progress.pct} 100"/></svg>
            <b>${progress.text}</b><span>${t('奖金解锁','Vested')}</span>
          </button>`:''}
        </div>
        <div class="between payline">
          ${vesting?`<button class="agenda" data-action="vesting" aria-haspopup="dialog">
            <strong>${t('解锁计划','Release schedule')}${icon('chevronRight',15)}</strong>
            <span>${t('待解锁','Locked')} <span data-private></span> A9</span>
          </button>`:`<button class="agenda" data-action="details" aria-haspopup="dialog"><strong>${t('查看记录','View pass')}${icon('chevronRight',15)}</strong></button>`}
          <button data-action="claim" aria-haspopup="dialog" class="btn primary" ${bill.canClaim?'':'disabled'}><span>${claimAction(bill)}</span> ${icon('upRight',17)}</button></div>
      </section>`}
    </div>
    ${phoneLayout()?infoButton('vault-info','cards',t('金库详情','Vault details'),
      t(`冲关卡 ${count} 张 · 冲关记录 ${state.certificates.length} 条`,`Cards · ${count}    Passes · ${state.certificates.length}`)):inventory(cards,count,false)}
    <section class="box-shelf panel" aria-label="${t('我的秘境','My realms')}">
      <div class="box-head"><h2>${t('我的秘境','My realms')}</h2>
      <a class="inline" href="#/market?tab=chests">${t('浏览秘境','Browse realms')}${icon('arrowRight',16)}</a></div>
    </section>`;
}

export function openVaultInfo() {
  const {summaryByTier:cards}=demoQuestCardsMine();
  const count=tiers.reduce((n,tier)=>n+cards[tier].owned,0);
  openModal(t('金库详情','Vault details'),`<div class="vault-info">${inventory(cards,count,true)}</div>`);
}

function inventory(cards,count,inSheet){
  return `<div class="section-head"><h2>${t('冲关卡','Quest cards')} <span class="figures">${count}</span></h2>
      <a href="#/market?tab=fusion" class="btn">${icon('layers',18)}${t('合成','Fusion')}</a></div>
    <div class="collection">${tiers.map(tier=>{
      const n=cards[tier];
      return `<button class="panel collectible" data-action="card" aria-haspopup="dialog" data-tier="${tier}">
        <span class="preview-card ${n.owned>1?'stacked':n.owned?'':'dim'}">${card(tier)}</span>
        <span class="between"><b>${n.owned?t('持有 × ','Owned × ')+n.owned:t('未持有','Unowned')}</b>${icon('upRight',16)}</span></button>`;
    }).join('')}</div>
    <div class="section-head"><h2>${t('冲关记录','Quest passes')}</h2><span>${t('锁仓本金','Original stake')}</span></div>
    <div class="panel vault-passes">${certificates(inSheet)}</div>`;
}
function guestInvitation(invite){
  const sender=Number(invite.get('from'));
  const demo=invite.get('ref')===state.user.referralCode;
  return `<div class="page-head"><div class="title">
      <a href="#/round" class="circle" aria-label="${t('返回冲关','Back to Quest')}">${icon('arrowLeft')}</a>
      <h1>${t('好友挑战','Friend challenge')}</h1></div></div>
    <section class="panel quest-art guest-round">
      <picture><source type="image/avif" srcset="foil/crest.avif"><img src="foil/crest.webp" alt="" width="420" height="455"></picture>
      <div class="guest-copy">
        <div class="guest-tag">${demo && validFace(sender)?face(sender,36):icon('flag',20)}
          ${demo?t('好友邀你试一轮','A friend invited you to play'):t('访客体验','Guest preview')}</div>
        <h2>${t('最后一格，能过吗？','Will the last hour save the round?')}</h2>
        <p>${t('12 格亮满 8 格就通关。已经亮了 7 格，还剩最后一小时。','You need 8 of 12 hits to pass. You have 7 and just one hour left.')}</p>
        <button class="btn primary" data-action="practice" aria-haspopup="dialog">${t('30 秒试玩','Try in 30 sec')}${icon('arrowRight',18)}</button>
        <small>${t('无需钱包 · 不花钱 · 不发奖','No wallet, charges or prizes')}</small>
      </div>
    </section>
    <div class="guest-next"><span>${t('演示邀请，不会自动加入战队。','Demo invite. You won’t join a squad automatically.')}</span>
      <a class="inline" href="#/round">${t('查看冲关','Explore Quest')}${icon('chevronRight',17)}</a></div>`;
}

export function team() {
  const query=new URLSearchParams(location.search);
  const fragment=new URLSearchParams(location.hash.split('?')[1]);
  if(query.has('ref') || fragment.has('ref'))return guestInvitation(fragment.has('ref')?fragment:query);
  const p=state.shared, current=p.team;
  const invite=fragment.get('teamId'),create=fragment.get('create');
  const candidate=invite?p.board.find(r=>r.id===invite):null;
  const creating=!invite&&create&&/^[\p{L}\p{M}\p{N}_· -]{2,16}$/u.test(create);
  if(!current){
    const label=candidate?candidate.name:creating?create:invite||create?t('无效的战队邀请','Invalid squad'):t('还没有战队','No squad yet');
    return `<div class="page-head"><h1>${t('我的战队','My squad')}</h1></div>
      <section class="panel joint-squad">
       <div class="squad-invitation">
         <img src="foil/crest.webp" alt="" width="105" height="114">
         <small>${creating?t('待确认创建','New squad'):candidate?t('战队邀请','Squad invitation'):t('战队','Squad')}</small>
         <h2>${clean(label)}</h2>
         ${candidate?`<p>${clean(candidate.id)} · ${num(candidate.members)} ${t('名队员','members')}</p>`:''}
       </div>
       <div class="squad-self">${face(p.avatar,32)}<b>${clean(p.name)}</b><span>${clean(p.account)}</span></div>
       <p>${creating?t('确认后创建并加入战队，个人邀请关系不变。','Create and join. Personal referrals stay the same.'):candidate?t('确认后加入战队，个人邀请关系不变。','Confirm to join. Your personal referrals stay the same.'):t('先去 T9 选队，回到 A9 确认。个人邀请关系不变。','Choose in T9 and confirm in A9. Personal referrals stay the same.')}</p>
       ${candidate||creating?`<button class="btn primary" data-action="team-accept">${creating?t('确认创建「'+clean(label)+'」','Confirm creation'):t('确认加入战队','Confirm membership')}</button>`:''}
       <a class="joint-link" href="/#team">${candidate||creating?t('返回 T9','Back to T9'):t('去 T9 选择或创建战队','Find a squad in T9')} →</a></section>`;
  }
  const s=p.standalone?state.team:{name:current.name,teamStakedTon:p.squadStake,teamStakedTarget:Math.max(700000,p.squadStake),membersActive:current.members,directInvites:p.assists,topMembers:p.members};
  const pct=100*s.teamStakedTon/s.teamStakedTarget;
  return `<div class="page-head"><div class="title"><a href="#/round" class="circle" aria-label="${t('返回','Back')}">${icon('arrowLeft')}</a><h1>${t('我的战队','My squad')}</h1></div>
    <button class="btn primary" data-action="invite" aria-haspopup="dialog">${icon('plus',18)}${t('邀请好友','Invite')}</button></div>
    ${state.shared.standalone?'':`<div class="joint-strip"><a href="/#team">${t('去 T9 看首冲人数','Back to T9')} →</a><a href="#/round">${t('前往冲关','Quest')} →</a></div>`}
    <div class="dashboard squad">
      <section class="panel squad-funds">
        <button class="captain" data-action="avatars" aria-haspopup="dialog" aria-label="${t('更换头像','Choose avatar')}">${face(undefined,40)}<span>${p.standalone?t(s.name,'A9 Quest Squad'):clean(s.name)}</span>${icon('edit',15)}</button>
        <picture><source type="image/avif" srcset="foil/crest.avif"><img src="foil/crest.webp" alt="" class="crest" width="420" height="455"></picture>
        <div><span class="dim-label">${t('战队总锁仓','Squad stake')} <b>${pct.toFixed(1)}%</b></span><strong class="amount">${num(s.teamStakedTon)} <em>A9</em></strong></div>
        <div class="meter" role="meter" aria-label="${t('战队锁仓目标','Squad stake goal')}" aria-valuemin="0" aria-valuemax="${s.teamStakedTarget}" aria-valuenow="${s.teamStakedTon}"><i style="--progress:${Math.min(100,pct)}%"></i></div>
        <div class="between"><span>${t('目标','Goal')} ${num(s.teamStakedTarget)} A9</span><b>${p.standalone?'Lv. '+s.level+' · '+t('队长','Captain'):current.id+' · '+current.first+' '+t('首冲','first entries')}</b></div>
      </section>
      <section class="panel linked">
        <div><span>${icon('team',18)}${p.standalone?t('成员 / 上限','Members / cap'):t('成员','Members')}</span><b>${num(s.membersActive)}${p.standalone?'<small>/'+s.membersTotal+'</small>':''}</b></div>
        <div><span>${icon('link',18)}${p.standalone?t('直接邀请','Invited'):t('本轮助力','Assists')}</span><b>${num(s.directInvites)}</b></div>
        <button data-action="copy" aria-label="${t('复制邀请码','Copy invite code')} ${state.user.referralCode}">
          ${t('复制邀请码','Copy invite code')}<b>${state.user.referralCode}${icon('copy',15)}</b>
        </button>
      </section>
    </div>
    <div class="section-head"><h2>${t('队内排名 · 按锁仓金额','Squad standings')}</h2><span class="rank-count">${icon('trophy',16)}TOP ${s.topMembers.length}</span></div>
    <div class="panel ranking">${s.topMembers.map((m,i)=>`<div class="record"><span class="standing">${m.rank}</span>${face(p.standalone?[3,2,11][i]:m.avatar,38)}<b>${clean(m.addr)}</b>
      <div class="leader-bar" aria-hidden="true"><i style="width:${Math.round(m.ton*100/Math.max(s.topMembers[0].ton,1))}%"></i></div>
      <strong>${num(m.ton)} <em>A9</em></strong></div>`).join('')}</div>`;
}

const size=whole=>whole.length>11?'xl':whole.length>9?'lg':whole.length>7?'md':whole.length>5?'sm':'base';

// Each compact value is backed by the exact amount in the detail sheet.
export function paintFunds(){
  const node=document.querySelector('.balance-number');
  if(!node)return;
  const shortcut=document.querySelector('.vault-shortcut');
  if(shortcut)shortcut.onclick=event=>{
    if(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey||location.hash!==shortcut.hash)return;
    event.preventDefault();
    const shelf=document.querySelector('.box-shelf');
    if(shelf){shelf.tabIndex=-1;shelf.focus({preventScroll:true});shelf.scrollIntoView({block:'start'})}
  };
  const button=node.closest('button');
  const reference=button.querySelector('.valuation [data-private]');
  button.disabled=!!state.masked;
  if(state.masked){
    node.textContent='••••••';
    reference.textContent='••••••';
    button.removeAttribute('aria-label');
    return;
  }
  const value=available(), funds=overview(value);
  node.innerHTML=(funds.prefix?'<small>'+funds.prefix+'</small>':'')+funds.whole+
    (funds.fraction?'<span class="fraction">.'+funds.fraction+'</span>':'');
  reference.textContent=estimate()??t('暂无报价','No quote');
  button.setAttribute('aria-label',t('查看精确余额','Exact balance')+' · '+fullAmount(value)+' A9 · '+
    t('模拟估值','Demo estimate')+' '+reference.textContent);
}

// Only changed places lift on the next second.
function paintCounter(node, value, animate) {
  const button=node.parentElement;
  if(button.disabled!==!!state.masked)button.disabled=!!state.masked;
  if (state.masked) {
    if(!node.firstElementChild && node.textContent==='••••••')return;
    node.textContent='••••••';
    button.removeAttribute('aria-label');
    button.removeAttribute('data-size');
    return;
  }
  const label=t('查看可领明细','View claim breakdown')+' · '+fullAmount(value)+' A9';
  if(button.getAttribute('aria-label')===label)return;
  button.setAttribute('aria-label',label);
  const {whole,fraction,prefix}=overview(value);
  const first=node.lastElementChild?.childElementCount!==fraction.length ||
    node.querySelector('.whole')?.childElementCount!==whole.length;
  if(first) node.innerHTML='<small></small><span class="whole">'+'<i></i>'.repeat(whole.length)+
    '</span><span class="fraction">.'+'<i></i>'.repeat(fraction.length)+'</span>';
  const sign=node.firstElementChild;
  if(sign.textContent!==prefix)sign.textContent=prefix;
  const category=size(whole);
  if(button.dataset.size!==category)button.dataset.size=category;
  const update=(place,text,delay=0)=>{
    if(place.textContent===text)return;
    place.textContent=text;
    if(!first && animate) place.animate([
      {transform:'translateY(.25em)',opacity:.38},
      {transform:'translateY(-.025em)',opacity:1,offset:.72},
      {transform:'translateY(0)',opacity:1}
    ],{duration:285,delay,fill:'backwards',easing:'cubic-bezier(.18,.67,.32,1)'});
  };
  const units=sign.nextElementSibling.children;
  for(let i=0;i<whole.length;i++)update(units[i],whole[i]);
  const places=node.lastElementChild.children;
  for(let i=0;i<fraction.length;i++) update(places[i],fraction[i],i*7);
}

export function refreshReward(panel,bill,animate) {
  if(!bill || bill.pending || bill.ticketAddress!==panel.dataset.ticket)return;
  const counter=panel.querySelector('.reward-number');
  paintCounter(counter,bill.claimableTotalRaw,animate);
  const locked=panel.querySelector('.payline [data-private]');
  if(locked && !state.masked) {
    const text=overview(bill.lockedRemainingRaw).text;
    if(locked.textContent!==text) locked.textContent=text;
  }
  const {pct,text}=unlockProgress(bill);
  const dial=panel.querySelector('.dial');
  const label=dial?.querySelector('b');
  if(label && label.textContent!==text){
    label.textContent=text;
    dial.querySelector('circle+circle').setAttribute('stroke-dasharray',pct+' 100');
    dial.setAttribute('aria-label',t('奖金解锁进度','Rewards unlocked')+' · '+text);
  }
  const claim=panel.querySelector('[data-action=claim]');
  if(claim.disabled===bill.canClaim){
    claim.disabled=!bill.canClaim;
    claim.querySelector('span').textContent=claimAction(bill);
  }
}
