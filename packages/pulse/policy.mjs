// The existing bilingual policy documents are the sole source for the body copy.
import {documentHead, documentFooter, documentLink, icon, pair, principalLosses} from './reader.mjs';

const titles = {
  terms: [
    ['钱包与资产','Wallet and assets','钱包','Wallet'],
    ['冲关与本金风险','Quest and principal risk','风险','Risk'],
    ['冲关卡、市场与宝箱','Cards, market and chests','市场','Market'],
    ['合规与风险','Compliance and risk','合规','Use']
  ],
  privacy: [
    ['我们使用哪些信息','Information we use','信息使用','Data use'],
    ['你的选择','Your choices','你的选择','Choices'],
    ['公开链上记录','Public on-chain records','链上记录','On-chain']
  ]
};

function splitAt(text,start){
  const i=text.indexOf(start);
  if(i<1)throw Error('Review policy translation near '+start);
  return [text.slice(0,i).trim(),text.slice(i)];
}

function paragraphs(source,key){
  const sections=[...source.matchAll(/<section class="document-section"[^>]*>([\s\S]*?)<\/section>/g)];
  const rows=text=>[...text.matchAll(/<(li|p)>(.*?)<\/\1>/gs)].map(m=>m[2]);
  const zh=sections.map(([,section],i)=>{
    if(!section.includes('>'+ (i+1)+'. '+titles[key][i][0]+'</h2>'))throw Error('Review '+key+' heading');
    return rows(section);
  });
  const translation=source.match(/<section class="translation"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  const en=rows(translation);
  const terms=key==='terms';
  if(zh.map(a=>a.length).join()!==(terms?'1,7,3,1':'4,1,1') || en.length!==(terms?11:3))
    throw Error('Review '+key+' structure');
  const [opening,first]=splitAt(en[0],terms?'A9 is non-custodial':'We use your public');
  const intro=source.match(/<header class="document-head">[\s\S]*?<p>(.*?)<\/p>/)?.[1];
  if(!intro)throw Error('Missing policy scope');
  const english=terms?[[first],en.slice(1,8),[...splitAt(en[8],'10-to-1 fusion'),en[9]],[en[10]]]
    :[[...splitAt(first,'Telegram entry'),...splitAt(en[1],'Essential cookies')],...splitAt(en[2],'Public TON').map(s=>[s])];
  // Never silently omit or relocate an unmatched clause.
  if(english.some((group,i)=>group.length!==zh[i].length) || [opening,...english.flat()].join(' ')!==en.join(' '))
    throw Error('Review '+key+' alignment');
  // The two quick-reference tables must still agree with both source languages.
  if(terms){
    const [early,late,exit]=principalLosses.map(row=>row[2]+'%');
    if(!zh[1][0].includes('提前解押销毁本金的 '+exit) || !english[1][0].includes('burns '+exit) ||
       !zh[1][2].includes('前 6 小时锁仓损失本金的 '+early+'，之后锁仓损失 '+late) ||
       !english[1][2].includes(early+' of principal for locks in the first 6 hours or '+late+' for later locks'))
      throw Error('Review principal loss summary');
  } else if(!zh[0][3].includes('钱包核验（15 分钟）、登录（7 天）和邀请（30 天）') ||
            !english[0][3].includes('wallet verification (15 minutes), sign-in (7 days), and referrals (30 days)')){
    throw Error('Review cookie lifetimes');
  }
  for(const copy of [intro,...zh.flat(),...en]){
    if(/[<>]/.test(copy.replaceAll(/<\/?strong>/g,'')))throw Error('Unexpected markup in '+key);
  }
  return {zh,english,scope:pair(intro,opening)};
}

// A folded sheet with a metal rim and a green seal. All paths are local.
function artwork(key){
  if(key==='privacy')return '<picture><source srcset="/foil/crest.avif" type="image/avif"><img src="/foil/crest.webp" width="220" height="220" alt=""></picture>';
  return `<svg viewBox="0 0 220 220" fill="none">
    <defs>
      <linearGradient id="rim" x2=".6" y2="1"><stop stop-color="#fcffff"/><stop offset=".27" stop-color="#6a767b"/><stop offset=".48" stop-color="#f5ffff"/><stop offset=".65" stop-color="#323e40"/><stop offset=".92" stop-color="#c6d1d1"/><stop offset="1" stop-color="#637376"/></linearGradient>
      <linearGradient id="face" x2=".8" y2="1"><stop stop-color="#536266"/><stop offset=".38" stop-color="#1c272a"/><stop offset=".85" stop-color="#080e11"/><stop offset="1" stop-color="#253236"/></linearGradient>
      <radialGradient id="seal" cx=".28" cy=".2" r=".85"><stop stop-color="#caffe0"/><stop offset=".34" stop-color="#73ff5f"/><stop offset=".74" stop-color="#32f925"/><stop offset="1" stop-color="#0fae08"/></radialGradient>
    </defs>
    <g transform="rotate(12 110 110)">
      <rect x="37" y="29" width="132" height="165" rx="16" fill="#0c1315" stroke="url(#rim)" stroke-width="5"/>
      <path d="M61 17h76l37 37v116q0 15-15 15H61q-15 0-15-15V32q0-15 15-15Z" fill="url(#face)" stroke="url(#rim)" stroke-width="6"/>
      <path d="M61 23h72v27q0 9 10 9h25v108q0 12-12 12H61q-9 0-9-10V33q0-10 9-10Z" stroke="#bfefde" opacity=".34"/>
      <path d="M135 17v28q0 10 11 10h28Z" fill="url(#rim)" stroke="#95a4a4" stroke-width="2"/>
      <path d="M67 83h79M67 101h69M67 119h47M67 137h34" stroke="url(#rim)" stroke-width="6" stroke-linecap="round"/>
      <image href="/mark.svg" x="61" y="33" width="38" height="38"/>
      <circle cx="153" cy="155" r="40" fill="#07100a" stroke="url(#rim)" stroke-width="5"/>
      <circle cx="153" cy="155" r="34" fill="url(#seal)" stroke="#84ff49" stroke-width="1.5"/>
      <circle cx="153" cy="155" r="29" stroke="#005203" stroke-opacity=".3"/>
      <path d="m137 155 10 10 20-22" stroke="#091708" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    </g></svg>`;
}

const labels=[
  ['锁仓与通关','Staking and passing'],['奖金与领取','Rewards and claims'],['未通关时','If the round fails'],
  ['销毁与滚存','Burns and carryover'],['最终轮与空轮','Final and empty rounds'],['逾期未结算','Delayed settlement'],['转账与退款','Transfers and refunds'],
  ['用卡额度','Entry limits'],['合成与交易','Fusion and trading'],['订单与配送','Orders and delivery']
];
const categories=['Wallet','Telegram','Browser preferences','Essential cookies'];
const number=i=>String(i+1).padStart(2,'0');
const units=text=>text.replace(/\+?\d+(?:,\d{3})*(?:\.\d+)?(?:%| (?:A9|GRAM|分钟|小时|天|份|张|笔|倍|minutes|hours|days))/g,'<span class="unit">$&</span>');
function summary(terms){
  const items=terms?
    principalLosses.map(([zh,en,loss])=>[loss+'%',zh,en]):
    [[pair('15 分钟','15 min'),'钱包核验','Wallet verification'],[pair('7 天','7 days'),'登录','Sign-in'],[pair('30 天','30 days'),'邀请','Referral']];
  return `<aside class="summary-box"><h3>${icon(terms?'shield':'clock')}${terms?pair('本金损失比例','Loss of principal'):pair('必要 Cookie 有效期','Essential cookie lifetimes')}</h3>
    <dl>${items.map(([value,zh,en])=>`<div><dt>${pair(units(zh),units(en))}</dt><dd>${value}</dd></div>`).join('')}</dl>
    ${terms?`<div class="example-note">${pair('网络费另计','Network fees apply separately')}
      ${documentLink('greenpaper','#scenarios',['查看 1,000 A9 示例','See the 1,000 A9 example'].map(text=>text+icon('forward')))}</div>`:''}
    </aside>`;
}
function clause(terms,i,j,zh,en){
  let heading='';
  if(terms&&(i===1||i===2))heading=pair(...labels[(i===1?0:7)+j]);
  if(!terms&&i===0){
    const match=zh.match(/^<strong>(.*?)<\/strong>：(.*)$/s);
    if(!match)throw Error('Review privacy section labels');
    heading=pair(match[1],categories[j]);
    zh=match[2];
  }
  return `<div class="clause">${heading?'<h3>'+heading+'</h3>':''}<p>${pair(units(zh),units(en))}</p></div>`;
}

export function policyPage(key,source,css,homeLinks){
  const terms=key==='terms', {zh,english,scope}=paragraphs(source,key);
  const names=terms?['使用条款','Terms of Use']:['隐私政策','Privacy Policy'];
  const title=names.join(' · ')+' — A9';
  const sections=titles[key].map(([cn,en],i)=>`
    <section class="policy-section" aria-labelledby="section-${i+1}">
      <h2 id="section-${i+1}" tabindex="-1"><small aria-hidden="true">${number(i)}</small>${pair(cn,en)}</h2>
      ${terms&&i===1?summary(true):''}
      ${zh[i].map((copy,j)=>clause(terms,i,j,copy,english[i][j])).join('')}
      ${!terms&&i===0?summary(false):''}
    </section>`).join('');
  return documentHead(title,css,homeLinks)+`<main class="policy ${key}" id="paper-main" tabindex="-1">
    <div class="policy-hero">
      <div class="policy-copy"><div class="eyebrow" lang="en" aria-hidden="true">A9 / <span class="zh">${terms?'TERMS OF USE':'PRIVACY POLICY'}</span><span class="en">LEGAL</span></div>
        <h1>${pair(...names)}</h1><p>${scope}</p>
      </div>
      <div class="policy-art" aria-hidden="true">${artwork(key)}</div>
    </div>
    <div class="policy-layout">
      <div id="paper-toc"><nav class="policy-index" aria-label="目录 / Contents">
      ${titles[key].map(([cn,en,short,brief],i)=>`<a href="#section-${i+1}"><small aria-hidden="true">${number(i)}</small><span class="full">${pair(cn,en)}</span><span class="brief">${pair(short,brief)}</span>${icon('forward')}</a>`).join('')}
      </nav></div>
      <article>${sections}</article>
    </div>
    ${documentFooter(key,homeLinks)}
  </main></body></html>\n`;
}
