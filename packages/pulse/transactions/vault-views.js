import {boxShelfView,checkedBoxes,closeBoxes} from '../js/box-shelf.js';
import {ledger} from './ledger.js';

// Bind only shared drawing tools. Per-wallet data lives in the mounted views.
export function createVaultViews(ui) {
  const {t,element:el,icon,face,btn,row,stage,momentArt,panel}=ui;
  // These moments are only called from authenticated, user-initiated claims.
  function giftActions(dialog,t,share) {
    const link=(text,path,primary=false)=>{
      const a=el('a','btn wide'+(primary?' primary':''),text);
      a.href=path;
      a.onclick=()=>dialog.close();
      return a;
    };
    dialog.append(link(dialog.classList.contains('newbie-result')?t('去合成升级 T2','Fuse into T2'):t('去合成','Fuse cards'),'#/market?tab=fusion',true),
      share || link(t('去秘境商城','Browse realms'),'#/market'),
      link(t('查看金库','View vault'),'#/rewards'),el('div','share-feedback'));
    dialog.showModal();
  }

  function showNewbie(t,{count,limit}) {
    const title=t('新人冲关卡已入库','Starter cards delivered');
    const dialog=panel(t,title,'gift-result newbie-result');
    const art=momentArt();
    const n=Math.min(count,20);
    for(let i=0;i<n;i++){
      const tile=el('div','gift-card');
      tile.innerHTML=face('T1');
      tile.style.setProperty('--turn',((i-(n-1)/2)*5)+'deg');
      tile.style.setProperty('--delay',i*28+'ms');
      art.append(tile);
    }
    const qty=el('h2','');
    const roll=el('span','gift-roll');
    const track=el('span','');
    for(let i=0;i<=n;i++) track.append(el('b','','+'+Math.floor(count*i/n)));
    roll.append(track);
    qty.append(roll,el('small','',t(' 张 T1 冲关卡',' T1 cards')));
    qty.setAttribute('aria-label','+'+count+' T1');
    const quota=el('strong','moment-factor',limit.text+t(' A9 额度',' A9 capacity'));
    quota.title=limit.exact;
    dialog.append(el('div','moment-label',title),art,qty,quota,
      el('p','moment-next',t('10 张新人卡可合成 1 张绑定 T2','Fuse 10 starter cards into one bound T2')));
    giftActions(dialog,t);
  }

  function showFreeChest(t,receipt,chest,share) {
    const title=t('宝箱已开启','Chest opened');
    const dialog=panel(t,title,'delivery gift-result');
    const cardsOnly=receipt.amount.text==='0';
    const total=[...receipt.counts.values()].reduce((n,q)=>n+q,0);
    const qty=el('h2','',cardsOnly?'+'+total+t(' 张冲关卡',' cards'):'+'+receipt.amount.text+' A9');
    const line=el('div','moment-receipt',cardsOnly?'':t('获得冲关卡','Cards received'));
    if (!cardsOnly) qty.title=receipt.amount.exact;
    if (!receipt.counts.size && !cardsOnly) line.append(el('b','','0'));
    for (const [tier,n] of receipt.counts) line.append(el('b','',tier+' × '+n));
    dialog.append(el('div','moment-label',title),stage([...receipt.counts.keys()].slice(0,3),chest.tier),qty,line);
    giftActions(dialog,t,share);
  }

  function giftBanner(title,subtitle,label,fn,kind) {
    const bar = el('section','gift-banner '+kind);
    const art = el('span','gift-art');
    art.setAttribute('aria-hidden','true');
    if (kind === 'starter') {
      art.classList.add('m-chest-art');
      art.dataset.metal = 'bronze';
    } else art.innerHTML = kind==='assist' ? icon('team',26) : face('T1');
    const text = el('div','gift-text');
    text.append(el('strong','',title),el('small','',subtitle));
    bar.append(art,text,btn(label,fn,'primary'));
    return bar;
  }

  function freeChestStatus(status) {
    switch (status) {
      case 'ACTIVE': return t('进行中','In progress');
      case 'LOCKED': return t('待解锁','Locked');
      case 'READY': return t('可开启','Ready to open');
      case 'OPENED': return t('已开启','Opened');
      case 'EXPIRED': return t('已关闭','Closed');
      default: return t('状态待核实','Status unavailable');
    }
  }

  function renderGifts({slot,chain,id,eligible,mine,chests,assist,count,claim,chestMall,validChest,openGift,shareButton}) {
    slot.replaceChildren();
    chain.replaceChildren();
    if(id && eligible && !chests?.some(c=>c.chestId===id))
      slot.append(giftBanner(t('点一下帮好友助力','Help a friend'),t('仅限已激活钱包，无需转账','Active wallet · No transfer'),t('立即助力','Help now'),()=>assist(id),'assist'));
    if(count) slot.append(giftBanner(t('新人礼 · '+count+' 张 T1','Welcome · '+count+' T1 cards'),
      t('每个账户限领一次','Once per account'),t('免费领取','Claim free'),()=>claim('newbie'),'newbie'));
    else if(mine?.newbieClaimed) slot.append(el('small','muted',t('新人冲关卡已领取','Starter cards claimed')));
    else if(mine?.newbieQuota?.claimable===false) slot.append(el('small','muted',t('新人冲关卡已领完','Starter cards unavailable')));
    if (!chests) {
      if(chests===null) chain.append(el('p','',t('宝箱待确认','Chests unavailable')));
      return;
    }
    if (!chests.length && chestMall?.enabled) slot.append(giftBanner(t('免费新手箱','Free starter chest'),
      t('限量，领完即止','While supplies last'),t('领新手箱','Claim chest'),()=>claim('starter'),'starter'));
    for(const c of chests) {
      const line=el('div','tx-item');
      row(line,t(c.labelZh,c.labelEn),freeChestStatus(c.status)+(c.requiredAssists?' · '+c.currentAssists+'/'+c.requiredAssists:''));
      if(c.status==='READY' && validChest(c)){
        const canOpen=chestMall?.openEnabled===true;
        const open=btn(canOpen?t('箱子已入库 · 点击开启','In Vault · Open chest'):t('箱子已入库 · 暂未开放','In Vault · Opening paused'),()=>openGift(c),'primary');
        open.disabled=!canOpen;
        line.append(open);
      }
      if(c.status==='ACTIVE' && validChest(c)){
        row(line,t('助力码','Assist ID'),c.chestId);
        line.append(shareButton({chestId:c.chestId},t('一键分享助力','Share for help'),
          t('请帮我的 A9 免费宝箱助力，无需转账。','Help unlock my free A9 chest. No transfer required.')));
      }
      chain.append(line);
    }
  }
  return {
    renderGifts,showFreeChest,showNewbie,checkedBoxes,closeBoxes,
    boxShelf:options=>boxShelfView(options,ui),
    ledger:(host,client,wallet,current,masked,firstPage)=>ledger(host,t,client,wallet,current,masked,ui,firstPage)
  };
}
