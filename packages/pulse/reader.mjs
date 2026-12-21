// Compile one accessible document for both surfaces. The browser needs no reader script.
export const pair = (zh,en) => `<span lang="zh-CN">${zh}</span><span lang="en">${en}</span>`;
const art = {
  menu:'<path d="M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1"/>',
  day:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  night:'<path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z"/>',
  shield:'<path d="m12 2 8 3v6c0 5-4 9-8 11-4-2-8-6-8-11V5l8-3Zm0 6v5m0 3v.1"/>',
  swap:'<path d="M3 8h17l-4-4m5 12H4l4 4"/>',
  signatures:'<path d="m4 16 1-4L15 2l4 4L9 16l-5 1Zm9-12 4 4M3 21h18m-8-5 2 2 5-5"/>',
  block:'<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 10 9-5m-9 5L3 7m9 5v10"/>',
  forward:'<path d="M4 12h16m-6-6 6 6-6 6"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  chart:'<path d="M3 20h18M5 16v-5m5 5V7m5 9V9m5 7V3"/>',
  target:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>'
};
export const icon = key=>`<svg aria-hidden="true" class="i-${key}" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${art[key]}</svg>`;

// Engraved linework under the book. One static path, no frame-by-frame drawing.
function engraving(){
  const lines=Array.from({length:26},(_,i)=>
    `M0 ${244+i*5}C185 ${435-i*7} 225 ${-40+i*14} 411 ${138+i*6}S630 ${466-i*15} 800 ${12+i*4}`).join('');
  return `<svg class="engraving" aria-hidden="true" viewBox="0 0 800 400" preserveAspectRatio="none" fill="none" stroke="currentColor">
    <path d="${lines}"/><path class="thread" d="M0 284C185 379 225 72 411 186S630 346 800 44" stroke-width="2"/>
  </svg>`;
}

// App navigation is added after generating the reviewed body shared with offline C documents.
export function withReadingLinks(html){
  const questions=[
    ['signatures','entry-note','entry-guide','如何参加','How to join'],
    ['target','gate-example','gate-guide','怎样通关','How to pass'],
    ['clock','claim-note','claim-guide','何时可领','When to claim']
  ];
  const shortcuts=`<nav class="paper-questions" aria-label="常见问题 / Quick answers">
      ${questions.map(([symbol,,id,zh,en])=>`<a href="#${id}">${icon(symbol)}${pair(zh,en)}</a>`).join('')}
    </nav>`;
  const cover='<div class="paper-start">';
  if(!html.includes(cover))throw Error('Review reader cover');
  html=html.replace(cover,shortcuts+cover);
  for(const [,target,id] of questions){
    const attr='class="'+target+'"';
    if(html.indexOf(attr)<0 || html.indexOf(attr)!==html.lastIndexOf(attr))throw Error('Review reader anchor '+id);
    html=html.replace(attr,attr+' id="'+id+'" tabindex="-1"');
  }
  return html.replace(/(<p class="entry-note"[^>]*>.*?)<\/p>/s, (_,intro)=>
    intro + ' ' + pair('锁仓后，已用卡不退。','Used cards are not returned after staking.') + '</p>');
}

function opening(){
  const steps=[
    ['clock','24','h','锁仓期','Staking'],
    ['chart','12','h','冲价期','Challenge'],
    ['target','8',' / 12','达标门槛','Required hits']
  ];
  return `<div class="paper-opening">
    <div class="paper-cover">
      ${engraving()}
      <div class="cover-copy">
        <h1>${pair('A9 绿皮书','A9 Greenpaper')}</h1>
        <p>${pair('从插卡锁仓到结算，读懂通关条件、奖金分配和本金风险。','Explore the rules, how rewards unlock and what you could lose.')}</p>
        <div class="paper-cover-links"><a href="#principal-risk">${icon('shield')}${pair('先看本金风险','Risk to principal')}${icon('forward')}</a></div>
      </div>
      <div class="paper-cover-art" aria-hidden="true"><img src="/foil/greenpaper.webp" width="668" height="714" fetchpriority="high" alt=""></div>
    </div>
    <div class="paper-start">${steps.map(([symbol,n,unit,zh,en])=>`<div>${icon(symbol)}<div><b>${n}<small>${unit}</small></b>${pair(zh,en)}</div></div>`).join('')}</div>
  </div>`;
}

function example(){
  const bars=[-3,5,3,7,-2,6,4,-4,5,8,-2,4];
  return `<figure class="gate-example">
    <figcaption><b>${pair('冲价示例','Example round')}</b>
      <span class="verdict" aria-live="polite">
        <strong class="pass-case">${pair('通关','Pass')} 8 / 12</strong>
        <strong class="miss-case">${pair('未通关','Miss')} 7 / 12</strong>
      </span>
    </figcaption>
    <div class="histogram" aria-hidden="true">${bars.map((v,i)=>`<div class="${v>0?'hit':'miss'}"><i style="--size:${Math.abs(v)*8}%"></i><small>${String(i+1).padStart(2,'0')}</small></div>`).join('')}</div>
    <div class="chart-key"><span>${pair('达标','Hit')}</span><span>${pair('未达标','Miss')}</span><span>${pair('目标价','Target')}</span></div>
    <div class="compare-row">
      <p class="pass-case">${pair('第 12 小时均价达标，刚好通关。','Hour 12 hits the target. A pass with 8 hits.')}</p>
      <p class="miss-case">${pair('第 12 小时未达标，差 1 次通关。','Hour 12 misses the target. One hit short.')}</p>
      <details class="compare"><summary>${icon('swap')}<span class="pass-case">${pair('少 1 次','One less hit')}</span><span class="miss-case">${pair('多 1 次','One more hit')}</span></summary></details>
    </div>
  </figure>`;
}

function vesting(source){
  // The example in chapter 4 is the source of the reward, not the principal.
  const amount=source.match(/id="paper-reward-cap"[^>]*>([\d,]+) A9</)?.[1];
  if(amount!=='5,000')throw Error('Review Greenpaper reward example');
  const reward=BigInt(amount.replaceAll(',',''));
  const points=[
    ['结算时','Settlement',20],
    ['满 7 天','Day 7',60],
    ['满 14 天','Day 14',100]
  ];
  const milestones=points.map(([zh,en,pct],i)=>{
    const unlocked=reward*BigInt(pct)/100n;
    return `<details name="unlock"${i===1?' open':''}><summary>${pair(zh,en)}<span class="visually-hidden"> ${pct}%</span></summary>
      <dl><div><dt>${pair('累计解锁','Unlocked')}</dt><dd>${unlocked.toLocaleString('en-US')} A9</dd></div>
      <div><dt>${pair('待解锁','Still locked')}</dt><dd>${(reward-unlocked).toLocaleString('en-US')} A9</dd></div></dl></details>`;
  }).join('');
  return `<figure class="vesting">
    <figcaption><b>${pair('奖金解锁','Vesting')}</b><span>${pair('示例','Example')} · ${amount} A9</span></figcaption>
    <div class="ramp" aria-hidden="true">
      <svg viewBox="0 0 300 100" preserveAspectRatio="none" fill="none">
        <path d="M0 80L300 0" vector-effect="non-scaling-stroke" stroke="currentColor" stroke-width="2.5"/>
      </svg>
      ${points.map(([,,pct])=>`<i style="--pct:${pct}%"><b>${pct}%</b></i>`).join('')}
    </div>
    <div class="milestones">${milestones}</div>
    <p>${pair('其余 80% 奖金从结算起分 14 天逐秒解锁。图中不含本金，累计解锁包含已领取的奖金。','The remaining 80% unlocks every second for 14 days from settlement. The chart excludes principal and includes rewards already claimed.')}</p>
  </figure>`;
}

function distribution(metrics){
  const shares=[70,12,18];
  let offset=0;
  const arcs=shares.map(share=>{
    if(!metrics.includes(share+'%'))throw Error('Review Greenpaper allocation');
    const arc=`<circle cx="100" cy="100" r="80" pathLength="100" stroke-dasharray="${share-.6} ${100-share+.6}" stroke-dashoffset="-${offset+.3}"/>`;
    offset+=share;
    return arc;
  }).join('');
  return `<div class="distribution">
    <div class="supply-wheel" aria-hidden="true">
      <svg viewBox="0 0 200 200" fill="none">
        <circle cx="100" cy="100" r="96" pathLength="100" stroke="currentColor" stroke-width="4" stroke-dasharray=".18 .82" opacity=".56"/>
        <g transform="rotate(-90 100 100)" stroke-width="20">${arcs}</g>
        <circle cx="100" cy="100" r="63" stroke="currentColor" opacity=".24"/>
      </svg>
      <picture><source type="image/avif" srcset="/foil/mint.avif"><img src="/foil/mint.webp" width="100" height="100" loading="lazy" decoding="async" alt=""></picture>
    </div>${metrics}
  </div>`;
}

export const principalLosses=[
  ['未通关 · 开轮后不足 6 小时入账','Failed · Credited in the first 6 hours',5],
  ['未通关 · 开轮满 6 小时起入账','Failed · Credited 6 hours or more after opening',10],
  ['锁仓期内提前解押','Early exit during staking',15]
];

function risk(){
  return `<section id="principal-risk" class="risk-table"><h3>${icon('shield')}${pair('本金可能损失多少？','How much could I lose?')}</h3>
    ${principalLosses.map(([zh,en,loss])=>`<div class="risk-row" style="--loss:${loss}%"><div>${pair(zh,en)}<small>${pair('可领回','Recoverable')} ${100-loss}%</small></div><b>−${loss}%</b></div>`).join('')}
    <p>${pair('提前解押销毁 15% 本金，本轮无法再从应用参赛。以上比例按 A9 数量计算，网络费另计。','Early exit burns 15% of your principal. You cannot re-enter this round in the app. Percentages refer to A9 amounts. Network fees apply separately.')}</p>
    <a href="#scenarios">${pair('查看 1,000 A9 示例','See the 1,000 A9 example')}${icon('forward')}</a></section>`;
}

function settlement(){
  const steps=[['chart','链下计算均价','Off-chain averages'],['signatures','多签提交结果','Multisig submission'],['block','合约结算','Contract settlement']];
  return `<figure class="settlement"><figcaption>${pair('主网结算设计','Mainnet settlement design')}</figcaption>
    <ol>${steps.map(([key,zh,en])=>`<li>${icon(key)}${pair(zh,en)}</li>`).join('')}</ol>
    <p>${pair('合约按提交的达标次数结算。要核对均价，请用原始成交记录复算。','The contract settles using the submitted hit count. To check the averages, recalculate them from the original trades.')}</p>
  </figure>`;
}

export function reader(source, css, homeLinks){
  // The five chapters and their detailed disclosures remain sourced from the common text.
  if(!source.includes('<nav class="paper-toc"') || !/id="principal-risk">[^\n]*5%[^\n]*10%[^\n]*15%/.test(source))throw Error('Review Greenpaper source');
  const chapters = source.slice(source.indexOf('<nav class="paper-toc"'))
    // Anchor the stationary column, not the floating links inside it.
    .replace('<nav class="paper-toc" id="paper-toc"', '<div id="paper-toc"><nav class="paper-toc"')
    .replace('</nav>', '</nav></div>').replace(' class="is-active"', '')
    .replace(/<p class="paper-risk" id="principal-risk">[\s\S]*?<\/p>/,risk())
    .replace(/(<div class="paper-body">)([\s\S]*?)(<p>[^\n]+链下计算[^\n]+<\/p>)/,
      (_,start,body,copy)=>start+copy+example()+body)
    .replace(/<dl class="paper-metrics">[\s\S]*?<\/dl>/,'')
    .replace('<details class="paper-details">', `<p class="entry-note"><strong>${pair('参赛准备','Before you enter')}</strong>${pair('应用每轮限参与一次，可选 1–3 张冲关卡。卡片只提供额度，你需自备等额 A9，另备 GRAM 支付网络费。','The app allows one entry per round. Choose 1–3 cards to set your stake. Supply the matching A9 yourself and keep GRAM for network fees.')}</p><details class="paper-details">`)
    .replace('规则与示例','目标价怎么算？').replace('Rules &amp; example','How is the target set?')
    .replace('<div class="paper-corridor">',`<p>${pair('参考均价 × 1.30 至 2.00，得到可设目标价的范围。','Multiply the reference average by 1.30 to 2.00 to obtain the target range.')}</p><div class="paper-corridor">`)
    .replace(/<div class="paper-tiers">[\s\S]*?(?=<span id="bp-principal-risk">)/, tiers=>{
      if(!['100%','20%','80%','14 天'].every(value=>tiers.includes(value)))throw Error('Review Greenpaper vesting');
      return `<p class="claim-note">${pair('通关结算时，可申请领取全部本金和 20% 奖金。只能领取尚未领过的部分，实际到账请核对收款钱包。','At settlement, a pass lets you claim all principal and 20% of your reward. Only unclaimed amounts are available. Check your wallet to confirm receipt.')}</p>${vesting(source)}`;
    })
    .replace(/(<dl class="paper-metrics">[\s\S]*?<\/dl>)\s*<div class="paper-meter supply-meter"[\s\S]*?<\/div>/,
      (_,metrics)=>distribution(metrics.replace('paper-metrics','paper-metrics allocation')))
    .replace(/<div class="paper-stamps"[\s\S]*?<\/div>/,'')
    .replace(/<div class="paper-meter" aria-hidden="true">[\s\S]*?<\/div>/g,'')
    .replace('<div class="paper-outcomes" aria-live="polite" aria-atomic="true">','<div class="paper-outcomes">')
    .replace('>奖金、退本与 Gas 试算<','>奖金、退本与网络费试算<')
    .replace('<div class="paper-proof">',()=>settlement()+'<div class="paper-proof">')
    .replaceAll('>链上验真<','>链上核验<').replace('>验真<','>核验<')
    .replace('>可设目标价走廊<','>目标价范围<')
    .replace(/<footer class="paper-footer">[\s\S]*?<\/footer>/, documentFooter('greenpaper',homeLinks));
  for (const key of ['paper-toc','gate-example','risk-table','vesting','distribution','allocation','paper-proof','paper-early-exit']) {
    if(!chapters.includes(key))throw Error('Review Greenpaper chapter: '+key);
  }
  return documentHead('A9 绿皮书 · Greenpaper',css,homeLinks)+`<main class="paper-book" id="paper-main" tabindex="-1">${opening()}${chapters}</body></html>\n`;
}

const documents={
  greenpaper:['绿皮书','Greenpaper'],
  terms:['使用条款','Terms of Use'],
  privacy:['隐私政策','Privacy Policy']
};
export function documentLink(key,anchor='',labels=documents[key]){
  const route=key==='greenpaper'?'/greenpaper/':'/'+key+'.html';
  return [['zh night',route],['zh day','/'+key+'/light/'],['en night','/'+key+'/en/'],['en day','/'+key+'/en-light/']]
    .map(([style,url])=>{
      const english=style.startsWith('en');
      return `<a class="${style}" lang="${english?'en':'zh-CN'}" href="${url+anchor}">${labels[+english]}</a>`;
    }).join('');
}

export function documentFooter(key,homeLinks){
  return `<footer class="paper-footer">
    <a class="to-top" href="#paper-main">${icon('forward')}${key==='greenpaper'?pair('回到封面','Back to cover'):pair('回到顶部','Back to top')}</a>
    <nav aria-label="相关页面 / Related pages">${homeLinks(false)}${Object.keys(documents).filter(k=>k!==key).map(k=>documentLink(k)).join('')}</nav>
  </footer>`;
}

// ICO fallback first, then scalable artwork. Versions are checked against the asset bytes.
export const iconLinks = `<link rel="icon" type="image/x-icon" sizes="16x16 32x32 48x48 64x64" href="/favicon.ico?v=9a459ab22390">
<link rel="icon" type="image/svg+xml" sizes="any" href="/mark.svg?v=4dc71ad651ac">`;

export function documentHead(title,css,homeLinks){
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title}</title>
<meta name="theme-color" content="#03090c">
${iconLinks}
<link rel="preload" href="/fonts/rubik-ui.woff2" as="font" type="font/woff2" crossorigin>
<style>${css}</style></head><body>
<header class="reader"><div class="bar">
${homeLinks(true)}
<a class="contents" href="#paper-toc">${icon('menu')}${pair('目录','Contents')}</a>
<details class="language"><summary><span class="zh"><bdi lang="en">EN</bdi></span><span class="en"><bdi lang="zh-CN">中文</bdi></span></summary><span id="english-title" aria-hidden="true"></span></details>
<details class="light"><summary>${icon('day')}${icon('night')}<span class="switch-light">${pair('浅色','Light')}</span><span class="switch-dark">${pair('深色','Dark')}</span></summary></details>
</div></header>
`;
}
