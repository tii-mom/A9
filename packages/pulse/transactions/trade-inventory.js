import {validPlanCard} from './preselection-store.js';

// The Vault and the Sell flow read the same snapshot. Never put the private
// card list on the Vault's long-lived cache. Only the picker needs IDs.
export function tradeInventory(mine,wallet,settings,withIds=false) {
  const {cards,summaryByTier,newbieClaimed,newbieQuota}=mine || {};
  const config={questCards:settings};
  const breakdown=new Map();
  const totals={}, groups=Object.create(null);
  for(let i=1;i<=5;i++){
    const tier='T'+i;
    breakdown.set(tier,{regular:0,starter:0,tradable:0,bound:0,duplicates:0,duplicateTrades:0,face:settings?.tiers?.[tier]?.faceValueRaw});
  }
  const stale=()=>{throw Object.assign(Error('CARD_CHANGED'),{code:'CARD_CHANGED'});};
  if(!wallet || !Array.isArray(cards) || mine.stale || mine.degraded || mine.snapshotStale)stale();
  const seen=new Map();
  for(const c of cards){
    if(!c || c.ownerUserId!==wallet || (c.ownerWalletKey!=null && c.ownerWalletKey!==wallet))stale();
    const counts=breakdown.get(c.tier);
    if(!counts)continue;
    const id=c.cardId;
    if(typeof id!=='string' || !/^qc_[a-f0-9]{12}$/.test(id) || !c.status)stale();
    const prior=seen.get(id);
    if(prior){
      if(['tier','status','sourceKind','tradable','faceValueRaw','serialNo','lockedRoundId','ownerWalletKey'].some(k=>prior[k]!==c[k]))stale();
      if(c.status==='OWNED'){
        counts.duplicates++;
        if(c.tradable)counts.duplicateTrades++;
      }
      continue;
    }
    seen.set(id,c);
    if(c.status!=='OWNED')continue;
    if(typeof c.tradable!=='boolean' || !validPlanCard(c,wallet,config))stale();
    if(!c.tradable){counts.bound++;continue;}
    const starter=c.sourceKind==='NEWBIE_FREE';
    counts.tradable++;
    counts[starter?'starter':'regular']++;
    if(withIds){
      const group=groups[starter?'starter':c.tier] ??= [];
      group.push([id,c.serialNo,c.sourceKind]);
    }
  }
  for(const [tier,c] of breakdown){
    const owned=c.bound+c.tradable;
    // Stores may count a repeated row either before or after deduplication.
    // An unexplained difference must never turn into a smaller sale pool.
    const reported=summaryByTier?.[tier];
    if(!reported || (reported.owned!==owned && reported.owned!==owned+c.duplicates))stale();
    if('tradableOwned' in reported && reported.tradableOwned!==c.tradable &&
      reported.tradableOwned!==c.tradable+c.duplicateTrades)stale();
    totals[tier]={owned};
  }
  return {summaryByTier:totals,newbieClaimed,newbieQuota,breakdown,groups};
}

const sell='#/market?tab=trade&view=sell&tier=';
export function starterTerms(t,el){
  const terms=el('p','trade-terms muted');
  terms.append(t('新人卡买卖双方可用净余额均须满 ','Both sides need at least '),
    el('strong','','100 A9'),t('。',' in net available funds. '),
    el('span','',t('买家还需能支付卡价。','The buyer must also afford the price.')));
  return terms;
}

export function tradeGroups(host,t,counts,el,selected){
  const total=el('div','trade-totals bill-row');
  const qty=el('b','', (selected?'T1 ':'')+t('可交易 ','Tradable '));
  qty.append(el('strong','',counts.tradable),t(' 张',''));
  const bound=el('small','',t('绑定 ','Bound '));
  bound.append(el('strong','',counts.bound),t(' 张',''));
  total.append(qty,bound);
  host.append(total);
  if(!counts.tradable)return;
  const tabs=el('div','trade-groups');
  for(const key of ['regular','starter']){
    if(!counts[key])continue;
    const a=el('a','trade-group');
    const name=key==='starter'?t('新人 T1','Starter T1'):t('普通 T1','Regular T1');
    a.href=sell+'T1&group='+key;
    a.dataset.group=key;
    const n=el('span');
    n.append(el('strong','',counts[key]),t(' 张',''));
    a.setAttribute('aria-label',name+' × '+counts[key]);
    a.append(el('span','',name),n);
    if(selected===key)a.setAttribute('aria-current','true');
    tabs.append(a);
  }
  host.append(tabs);
}

export function detailTradeRows({sheet,t,counts,tier,row,link,el,a9Line}){
  if(tier==='T1'){
    sheet.classList.add('trade-detail');
    tradeGroups(sheet,t,counts,el);
  }else{
    row(sheet,t('可交易','Tradable'),counts.tradable);
    row(sheet,t('绑定','Bound'),counts.bound);
  }
  row(sheet,t('单卡额度','Per card'),...a9Line(counts.face));
  if(counts.starter)sheet.append(starterTerms(t,el));
  if(counts.tradable)sheet.append(link(t('去卖卡','Sell'),sell+tier,'btn'));
}
