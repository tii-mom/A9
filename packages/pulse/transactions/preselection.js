import {cardFace,icon,illuminate} from '../js/primitives.js';
import {raw} from '../js/money.js';
import {ownedChoices,planLoss,planSnapshot,planTotal,sampleCards,selectionError} from './preselection-store.js';

const edit='#/round?plan=edit', saved='#/round?plan=saved';
const glyph=path=>`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.9" aria-hidden="true"><path d="${path}"/></svg>`;
const starter=c=>c.sourceKind==='NEWBIE_FREE';
const title=(c,t)=>(starter(c)?t('新人 ','Starter '):'')+c.tier;
const sumText=(cards,t)=>cards.length?cards.map(c=>title(c,t)).join(' + '):t('尚未选卡','No cards');
const gram=n=>raw(n).replace(/^(\d+)$/,'$1.00').replace(/\.(\d)$/,'.$10')+' GRAM';
const localNote=t=>t('仅保存在本机此浏览器，网页与小程序不同步。','Saved only in this browser. Web and Mini are separate.');
const noteText=(code,t)=>({
  blocked:t('本机存储不可用或已满，未能保存。请检查权限和空间。','Storage blocked or full. Not saved. Check permissions and space.'),
  corrupt:t('本地预选已损坏，请重新选择并保存。','The saved plan is damaged. Choose again and save.'),
  scope:t('暂不能确认当前身份与轮次。','Unable to confirm the account or round.'),
  conflict:t('另一页面已更改预选，请刷新后再操作。','Your plan changed in another tab. Refresh before editing.'),
  invalid:t('卡片或金额已变化，请重新选择。','Cards or amounts changed. Select again.'),
  full:t('已选满 3 张，请先取消一张。','Up to 3 cards. Remove one before adding another.'),
  starter:t('新人卡每轮最多 1 张，转手后也一样。','One starter card per round, including resold cards.'),
  duplicate:t('卡号重复，请刷新后重试。','Duplicate card number. Refresh and try again.'),
})[code] || '';

function bar(t,back,done,open=false) {
  return `<div class="plan-top">
    <a href="${back}" aria-label="${back===saved?t('取消修改','Cancel changes'):t('返回首页','Back to Quest')}">${icon('chevronRight',22)}</a>
    <strong>${open?t('第 1 轮 · 预选方案','Round 1 · Your plan'):done?t('第 1 轮 · 全民准备期','Round 1 · Preparation'):t('提前选卡','Choose cards early')}</strong>
    <button ${done?'data-action="round-info"':'data-plan-rules'} aria-haspopup="dialog">${done?t('详情','Details'):t('规则','Rules')}</button>
  </div>`;
}

function riskInfo(t,config,cards) {
  const {principal}=planTotal(cards);
  const pct=n=>raw(n,2)+'%';
  const early=pct(config.failEarlyBurnBps), late=pct(config.failLateBurnBps), exit=pct(config.earlyExitBurnBps);
  const span=config.earlyWindowSeconds;
  const time=span%3600 ? span+t(' 秒',' seconds') : span/3600+t(' 小时',' hours');
  const loss=(elapsed,leave)=>principal?' · '+raw(planLoss(principal,config,elapsed,leave))+' A9':'';
  const row=(text,value)=>`<div><span>${text}</span><b>${value}</b></div>`;
  return {
    label:t('未通关损失本金 '+early+' / '+late+' · 提前解押损失 '+exit,'Loss on failure '+early+' / '+late+' · Early exit '+exit),
    body:`<div class="plan-terms">
      <p>${t('每轮只可参加一次，选 1–3 张不同编号的卡。新人卡最多 1 张，转手后仍算新人卡。正常锁仓后卡不退。','Enter once per round with 1–3 distinct cards. At most one starter card, even after resale. Cards are consumed on staking.')}</p>
      <p>${t('各项本金损失分别计算，不叠加。未通关按实际开轮后入账时间计算。','These losses do not stack. The actual time credited after opening sets the failure rate.')}</p>
      ${row(t('未通关 · 前 '+time+'内','Failure · Before '+time),early+loss(0))}
      ${row(t('未通关 · 满 '+time+'起','Failure · From '+time),late+loss(span))}
      ${row(t('提前解押 · 本轮不可再参加','Early exit · No re-entry'),exit+loss(0,true))}
      <p>${t('示例卡不代表持仓。预选不占卡、不锁仓，不固定费率或取得优先资格。正式锁仓时每笔另附 GRAM，钱包网络费另计。','Samples are not holdings. Planning reserves no cards, funds, rate or priority. A stake attaches GRAM once per transaction, plus network fees.')}</p>
      <p>${localNote(t)}</p>
    </div>`,
  };
}

// Only an anonymous sample is readable when the public feed is unavailable.
// Never guess a network or surface and never consult an account partition.
export async function offlinePlan(data) {
  if (data?.config?.firstRound?.enabled===false || (!data?.first && !(data?.state==='STAKING_OPEN' && data.roundId===1))) return '';
  const {config}=data;
  const root=document.documentElement;
  const {plan}=await planSnapshot({config,surface:root.dataset.surface});
  if (plan?.mode!=='sample' || !plan.cards.every(c=>
    c.faceValueRaw===config?.questCards?.tiers?.[c.tier]?.faceValueRaw)) return '';
  const t=(zh,en)=>root.lang==='en'?en:zh;
  return `<section class="panel plan-offline">
    <h2>${t('访客示例预选 · 只读','Guest sample · Read only')}</h2>
    <p>${sumText(plan.cards,t)} · ${raw(planTotal(plan.cards).principal)} A9</p>
    <p>${t('仅为试算，请联网后重新核对。','Estimate only. Recheck when online.')}</p>
  </section>`;
}

async function ownerOK({wallet,checkOwner}) {
  if (!wallet) return true;
  try { return await checkOwner()===wallet; }
  catch { return false; }
}

async function persist(ctx,snap,plan,valid) {
  if (!snap.write) return snap.fault;
  if (!await ownerOK(ctx)) return 'scope';
  return valid()?snap.write(plan,valid):'inactive';
}

function result(host,ctx,plan) {
  const {t,show,timing='',reminder='',data,current}=ctx;
  const {cards,mode}=plan;
  const {principal,attached}=planTotal(cards);
  const open=data.state==='STAKING_OPEN' && data.roundId===1;
  const many=cards.length>1;
  const changed=cards.some(c=>c.faceValueRaw!==data.config.questCards?.tiers?.[c.tier]?.faceValueRaw);
  const caption=mode==='sample'?t('示例方案','Sample'):t('本人方案','My cards');
  const identify=c=>{
    if (mode!=='mine') return title(c,t);
    const repeat=cards.some(other=>other!==c && other.cardId.slice(-6)===c.cardId.slice(-6));
    return title(c,t)+' · '+c.cardId.slice(repeat?-12:-6);
  };
  const summary=many?t(cards.length+' 张冲关卡',cards.length+' cards'):title(cards[0],t)+' × 1';
  host.innerHTML=`<div class="plan-body plan-saved${many || mode==='mine'?' plan-multiple':''}">
    ${bar(t,'#/round',true,open)}
    <div class="plan-success">
      <h1><i>${icon('check',18)}</i>${t('预选已保存','Plan saved')}</h1>
      <p>${open?t('预选不代表锁仓，实际状态请看本轮记录','A plan does not confirm staking. Check this round’s records.'):t('尚未锁仓，开轮后需本人确认','Not staked. Confirm when staking opens.')}</p>
    </div>
    <div class="tx-quest plan-art">
      <div class="quest-stage"><div class="halo"></div>
        <div class="plan-cards" data-count="${cards.length}">
          ${cards.map((c,i)=>`<button aria-label="${t('放大 ','Enlarge ')+identify(c)}" data-lens="${i}" aria-haspopup="dialog">${cardFace(c.tier,c.faceValueRaw)}</button>`).join('')}
        </div>
      </div>
    </div>
    <div class="plan-summary">
      <h2>${summary}<small>${caption}</small></h2>
      ${many || mode==='mine'?`<p class="plan-names">${cards.map(identify).join(' + ')}</p>`:''}
      <p>${changed?noteText('invalid',t):t('自备 <b>'+raw(principal)+' A9</b> 与 '+gram(attached)+'，网络费另计','Bring <b>'+raw(principal)+' A9</b> + '+gram(attached)+', plus network fees')}</p>
    </div>
    ${timing}
    <div class="plan-next">
      ${open?`<a class="btn primary" href="#/round?view=stakes&amp;from=plan">${t('核对本轮记录与实卡','Check records and cards')}</a>`:reminder}
      <div class="plan-links">
        ${open?'':`<a href="${edit}">${glyph('m15 5 4 4M4 16l-1 5 5-1L21 7a2 2 0 0 0-4-4Z')}${t('修改选卡','Edit cards')}</a><i></i>`}
        <a href="#/rewards?view=benefits&amp;gift=starter&amp;from=plan">${glyph('M4 10v11h16V10M2 7h20v4H2zM12 7v14M12 7C1 7 5-4 12 7C23 7 19-4 12 7')}${t('查看领卡资格','Check eligibility')}</a>
      </div>
      <p class="plan-local">${localNote(t)}</p>
    </div>
  </div>`;
  for (const button of host.querySelectorAll('[data-lens]')) button.onclick=async ()=>{
    if (!current()) return;
    if (mode==='mine' && !await ownerOK(ctx)) {
      if (current()) host.textContent=noteText('scope',t);
      return;
    }
    if (!current()) return;
    const c=cards[button.dataset.lens];
    show(title(c,t)+(mode==='mine'?' · '+c.cardId:''),`<div class="plan-lens">${cardFace(c.tier,c.faceValueRaw)}</div><p class="plan-inspect">${caption} · ${t('自备本金 ','Principal ')+raw(c.faceValueRaw)} A9</p>`,'',button);
    void illuminate(document.querySelector('#modal .plan-lens'),c.tier);
  };
}

const latest=new WeakMap();
export async function mountPlan(ctx) {
  const {host,wallet,t,data,view,current,surface,restorePlan}=ctx;
  const options={wallet,config:data.config,surface};
  const valid=()=>host.isConnected && latest.get(host)===ctx && current();
  latest.set(host,ctx);
  const snap=await planSnapshot(options);
  if (!valid()) return;
  const open=data.state==='STAKING_OPEN' && data.roundId===1;
  // Recheck the shared browser session before showing a saved private plan.
  // The editor's mine mode always reads fresh, authenticated inventory.
  if (wallet && snap.plan && (view==='saved' || (view==='edit' && snap.plan.mode==='sample'))) {
    const active=await ownerOK(ctx);
    if (!valid()) return;
    if (!active) {
      host.innerHTML=bar(t,'#/round',true,open)+`<p role="status">${noteText('scope',t)}</p>`;
      return;
    }
  }
  if (view==='edit' && !open && data.first) {
    const previous=restorePlan?.key && restorePlan.key===snap.key ? restorePlan : null;
    return editor(ctx,previous?.snap || snap,previous);
  }
  if (view==='saved' && snap.plan) return result(host,ctx,snap.plan);
  const visitor=wallet && !snap.fault && !snap.plan && (await planSnapshot({...options,wallet:null})).plan;
  if (!valid()) return;
  if (view==='home') {
    const start=host.querySelector('[data-plan-start]');
    if (start && (snap.plan || visitor)) {
      start.hidden=false;
      start.href=saved;
      const text=[...start.childNodes].find(n=>n.nodeType===3&&n.textContent.trim()) || start.querySelector('span');
      const label=snap.plan?t('查看已保存的预选','View saved plan'):t('查看访客示例方案','View guest plan');
      if (text) text.textContent=label;
      else start.prepend(label);
    }
    if (start && snap.fault) {
      const note=document.createElement('small');
      note.className='plan-storage-note';
      note.textContent=noteText(snap.fault,t);
      start.parentNode.querySelector('.plan-storage-note')?.remove();
      start.after(note);
    }
    return;
  }
  if (visitor && open) return result(host,ctx,visitor);
  host.innerHTML=`<div class="plan-body plan-empty">
    ${bar(t,'#/round',true,open)}
    <p role="status">${visitor?t('发现本机访客试选的示例卡。沿用后仍是示例，实卡需本人另选。','A guest plan is available. It remains a sample. Choose actual cards separately.'):
      noteText(snap.fault,t) || t('此账户还没有预选方案。','No saved plan for this account.')}</p>
    ${visitor?`<button data-plan-import class="btn primary">${t('沿用访客示例方案','Use guest plan')}</button>`:''}
    <a class="btn" href="${open?'#/round':edit}">${open?t('返回首页','Back to Quest'):t('重新选卡','Pick cards')}</a>
  </div>`;
  const use=host.querySelector('[data-plan-import]');
  if (use) use.onclick=async ()=>{
    use.disabled=true;
    const code=await persist(ctx,snap,visitor,valid);
    if (!valid()) return;
    if (!code) return mountPlan(ctx);
    use.disabled=false;
    host.querySelector('[role=status]').textContent=noteText(code,t);
  };
}

const editors=new WeakMap();
export function capturePlan(app) {
  return editors.get(app.querySelector('.plan-editor'))?.();
}

function editor(ctx,snap,restore) {
  const {host,wallet,current,getCards,t,show,data}=ctx;
  const config=data.config, plan=snap.plan;
  const examples=sampleCards(config);
  if (examples.length!==5 || ![config.failEarlyBurnBps,config.failLateBurnBps,config.earlyExitBurnBps].every(n=>Number.isInteger(n)&&n>=0&&n<=10000)
      || !Number.isSafeInteger(config.earlyWindowSeconds) || config.earlyWindowSeconds<=0) {
    host.innerHTML=bar(t,'#/round',false)+`<p>${t('卡片与费用暂时无法核对，请刷新重试。','Card terms unavailable. Refresh and try again.')}</p>`;
    return;
  }
  const from=restore?.key===snap.key && snap.key ? restore : null;
  let mode=from?.mode || plan?.mode || 'sample';
  const picks=from?.picks || {
    sample:plan?.mode==='sample'?plan.cards.slice():[],
    mine:plan?.mode==='mine'?plan.cards.slice():[],
  };
  let limit=from?.limit || 3, choices=[], pending=false, reading=0;
  const selected=()=>picks[mode];
  const verified=()=>choices.length?selected():[];
  host.innerHTML=`<div class="plan-body plan-editor${wallet?' plan-member':''}">
    ${bar(t,plan?saved:'#/round',false)}
    <div class="plan-heading">
      <div class="between">
        ${wallet?`<div class="plan-modes">
          <button data-mode="sample">${t('示例卡','Samples')}</button>
          <button data-mode="mine">${t('我的可用卡','My cards')}</button>
        </div>`:`<h2>${t('选择示例卡','Choose samples')}</h2>`}
        <span aria-live="polite">${t('已选 ','Selected ')}<b data-plan-count>0</b> / 3</span>
      </div>
      <p>${t('每轮可选 1–3 张，新人卡最多 1 张。','1–3 per round. Up to one starter card.')}</p>
    </div>
    <div class="plan-rack" role="group"></div>
    <button class="plan-more" aria-expanded="false"></button>
    <div class="plan-feedback" role="status"></div>
    <div class="plan-bill">
      <div class="between"><span>${t('开轮后需自备','Principal needed')}</span><em data-plan-list></em></div>
      <div class="plan-amount"><strong data-plan-total></strong> A9</div>
      <div class="between"><span>${t('锁仓另附','Attached per stake')}</span><b data-plan-gram></b></div>
      <div class="between"><span>${t('钱包网络费','Wallet network fee')}</span><b>${t('另计','Separate')}</b></div>
    </div>
    <button class="plan-risk" data-plan-rules aria-haspopup="dialog">${icon('shieldAlert',16)}${riskInfo(t,config,[]).label}${icon('chevronRight',13)}</button>
    <div class="plan-actions">
      <p>${t('仅保存试选方案，不扣款、不占用卡片。','Planning only. No charge or card reservation.')}</p>
      <button class="btn primary" data-plan-save disabled>${glyph('M5 5q0-2 2-2h10q2 0 2 2v16l-7-4-7 4Z')}${t('保存预选方案','Save my plan')}</button>
      <div class="plan-fault" role="alert"></div>
      <p class="plan-local">${localNote(t)}</p>
      ${plan || snap.fault==='corrupt'?`<button data-plan-clear>${t('清除本地预选','Clear saved plan')}</button>`:''}
    </div>
  </div>`;
  const find=s=>host.querySelector(s);
  const root=find('.plan-editor'), rack=find('.plan-rack'), more=find('.plan-more');
  const save=find('[data-plan-save]'), clear=find('[data-plan-clear]'), fault=find('.plan-fault'), feedback=find('.plan-feedback');
  const valid=()=>root.isConnected && current() && latest.get(host)===ctx;
  const buttons=root.querySelectorAll('[data-mode]');
  editors.set(root,()=>({key:snap.key,mode,picks,limit,snap}));
  if (snap.fault) fault.textContent=noteText(snap.fault,t);
  for (const button of root.querySelectorAll('[data-plan-rules]')) button.onclick=()=>{
    if (!valid()) return;
    show(t('选卡规则与风险','Card rules and risks'),riskInfo(t,config,verified()).body,'',button);
  };

  function update() {
    const cards=verified();
    for (const b of rack.querySelectorAll('[data-card-index]')) {
      const c=choices[b.dataset.cardIndex];
      b.setAttribute('aria-pressed',String(cards.includes(c)));
    }
    const total=planTotal(cards);
    find('[data-plan-count]').textContent=cards.length;
    find('[data-plan-list]').textContent=sumText(cards,t);
    find('[data-plan-total]').textContent=raw(total.principal);
    find('[data-plan-gram]').textContent=gram(total.attached);
    save.disabled=pending || !cards.length || !choices.length;
    if (clear) clear.disabled=pending;
  }
  function paint() {
    const shown=choices.slice(0,limit);
    rack.innerHTML=shown.map((c,i)=>`<button data-card-index="${i}" data-tier="${c.tier}" aria-pressed="false">
      <span class="plan-print">${cardFace(c.tier,c.faceValueRaw)}<i>${icon('check',17)}</i></span>
      <span class="plan-kind">${starter(c)?t('新人卡','Starter'):t('普通卡','Regular')}</span>
      ${mode==='mine'?`<small>${c.cardId}</small>`:''}
    </button>`).join('');
    rack.setAttribute('aria-label',mode==='sample'?t('示例卡','Sample cards'):t('我的可用卡','My available cards'));
    more.hidden=choices.length<=3;
    more.setAttribute('aria-expanded',String(limit>3));
    more.innerHTML=(shown.length<choices.length?
      limit===3 && choices.length<=21?t('查看全部卡片','View all cards'):t('查看更多卡片','Show more cards'):
      t('收起卡片','Show fewer cards'))+icon('chevronRight',14);
    update();
  }
  function ready(list) {
    const previous=selected();
    // Re-associate only the same card, tier, provenance and amount. A lost
    // card cannot be replaced by an equal-value card, even in edit mode.
    const exact=previous.map(c=>list.find(item=>item.cardId===c.cardId && item.tier===c.tier &&
      item.sourceKind===c.sourceKind && item.faceValueRaw===c.faceValueRaw)).filter(Boolean);
    if (exact.length!==previous.length) feedback.textContent=noteText('invalid',t);
    picks[mode]=exact;
    if (mode==='sample') {
      choices=list;
      if (exact.some(c=>list.indexOf(c)>=limit)) limit=list.length;
    } else {
      choices=[...exact,...list.filter(c=>!exact.includes(c))];
      if (!list.length) feedback.textContent=t('暂无可用实卡，仍可使用示例卡。','No available cards. You can still use samples.');
    }
    paint();
  }
  async function chooseMode(next) {
    const seq=++reading;
    if (next!==mode) limit=3;
    mode=next;
    for (const b of buttons) b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
    feedback.textContent='';
    if (mode==='sample') return ready(examples);
    choices=[]; rack.replaceChildren(); more.hidden=true; update();
    feedback.textContent=t('正在核对可用卡…','Checking available cards…');
    try {
      const value=await getCards();
      if (!valid() || seq!==reading) return;
      feedback.textContent='';
      ready(ownedChoices(value?.cards,wallet,config));
    } catch (error) {
      if (!valid() || seq!==reading) return;
      feedback.textContent=error?.message==='DUPLICATE'?noteText('duplicate',t):t('暂时无法读取实卡，可先试选示例卡。','Unable to load your cards. You can still try samples.');
      const retry=document.createElement('button');
      retry.textContent=t('重试','Retry');
      retry.onclick=()=>chooseMode('mine');
      feedback.append(retry);
    }
  }
  for (const b of buttons) b.onclick=()=>{
    if (pending || !valid() || b.dataset.mode===mode) return;
    void chooseMode(b.dataset.mode);
  };
  more.onclick=()=>{
    if (!valid()) return;
    if (limit<choices.length) limit+=18;
    else {
      limit=3;
      const cards=selected();
      choices=[...cards,...choices.filter(c=>!cards.includes(c))];
    }
    paint();
  };
  rack.onclick=e=>{
    const button=e.target.closest('[data-card-index]');
    if (!valid() || pending || !button) return;
    const item=choices[button.dataset.cardIndex], cards=selected();
    const n=cards.indexOf(item);
    if (n>=0) cards.splice(n,1);
    else {
      const problem=selectionError(cards,item);
      if (problem) {
        feedback.textContent=noteText(problem,t);
        feedback.scrollIntoView({block:'nearest'});
        return;
      }
      cards.push(item);
    }
    feedback.textContent='';
    update();
  };
  async function write(next,href) {
    if (pending || !valid()) return;
    pending=true; update();
    const code=await persist(ctx,snap,next,valid);
    if (!valid()) return;
    if (!code) { location.hash=href; return; }
    pending=false; update();
    fault.textContent=noteText(code,t);
    fault.scrollIntoView({block:'nearest'});
  }
  save.onclick=()=>{
    if (!save.disabled) void write({mode,cards:selected()},saved);
  };
  if (clear) clear.onclick=()=>{
    if (clear.dataset.confirm) return void write(null,'#/round');
    clear.dataset.confirm='true';
    clear.textContent=t('再次点击确认清除','Tap again to clear');
  };
  void chooseMode(mode);
}
