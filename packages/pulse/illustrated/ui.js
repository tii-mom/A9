const {passes,unit,fmt,start,settle,claim,refund,path}=model()
const el=id=>document.getElementById(id), all=s=>[...document.querySelectorAll(s)]
const t=(a,b)=>document.documentElement.lang==='en'?b:a
for(const a of all('.switch'))a.onclick=()=>a.hash=location.hash

const topics=all('#paper-toc a').map(link=>({link,section:el(link.hash.slice(1))}))
let active,frame
function track(){
 frame=null
 const max=document.documentElement.scrollHeight-innerHeight
 const fraction=Math.min(1,Math.max(0,scrollY/Math.max(1,max)))
 el('progress').style.transform='scaleX('+fraction+')'
 const current=fraction===1?topics.at(-1):topics.filter(x=>x.section.getBoundingClientRect().top<=innerHeight*.26).at(-1)||topics[0]
 if(active===current)return
 active?.link.removeAttribute('aria-current')
 current.link.setAttribute('aria-current','location')
 el('chapter').dataset.number=current.link.firstChild.textContent
 el('chapter').textContent=current.link.firstChild.textContent+'   /   '+current.link.lastChild.textContent
 active=current
}
function sync(){frame??=requestAnimationFrame(track)}
for(const event of ['scroll','resize','pageshow'])window.addEventListener(event,sync,{passive:true})
if(window.ResizeObserver)new ResizeObserver(sync).observe(document.body)
sync()
for(const b of all('[data-copy]'))b.onclick=async()=>{
 const code=b.closest('.contract').querySelector('code')
 const label=b.querySelector('span')
 try{
  await navigator.clipboard.writeText(code.textContent)
  label.textContent=t('已复制','Copied')
 }catch{
  code.closest('.contract').dataset.manual=''
  const range=document.createRange()
  range.selectNodeContents(code)
  getSelection().removeAllRanges()
  getSelection().addRange(range)
  label.textContent=t('请手动复制','Copy manually')
 }
 clearTimeout(b.feedback)
 b.feedback=setTimeout(()=>label.textContent=t('复制','Copy'),2500)
}
el("model").querySelector(".legend").setAttribute("aria-pressed","true")
for(const b of all('.legend'))b.onclick=()=>{
 for(const item of all(".legend"))item.setAttribute("aria-pressed",item===b)
 el('pct').textContent=b.dataset.pct+'%'
 el('pool').textContent=b.childNodes[1].textContent.split(' ·')[0]
}
const inputs=all('input[inputmode]')
function raw(s){
 if(!/^\d{1,11}(\.\d{1,9})?$/.test(s))return 0n
 const [a,b='']=s.split('.')
 return BigInt(a+b.padEnd(9,'0'))
}
function draw(){
 const [b,total,p]=inputs.map(i=>raw(i.value))
 const flow=el('flow'),amount=el('amount')
 const pass=passes(Number(el('hits').value))
 const valid=b>0n&&b<=7000000000n*unit&&p>=100n*unit&&total>=p&&total<=10000000000n*unit
 el('time').disabled=!pass||!valid
 el('time').parentElement.hidden=!pass
 document.querySelector('.ticks').hidden=!pass
 for(const btn of all('[data-day]')){
  btn.disabled=el('time').disabled
  btn.setAttribute('aria-pressed',!btn.disabled&&+btn.dataset.day*86400===+el('time').value)
 }
 if(!valid){
  flow.textContent=t('预算须大于 0 且不超过 70 亿，100 ≤ 我的本金 ≤ 总本金 ≤ 100 亿，最多 9 位小数。','Budget over 0 up to 7 billion. 100 ≤ my stake ≤ total ≤ 10 billion. Up to 9 decimals.')
  amount.textContent='—';return
 }
 const {paid,carry,burn,bonus}=settle(b,total,p,pass?8:7)
 const width=Number((paid+burn)*10000n/b)/100
 const main = pass ? t('分给大家 ','Shared ') + a9Markup(paid) : t('永久销毁 ','Burned ') + a9Markup(burn)
 const tone=pass?'var(--lime)':'var(--risk)'
 flow.innerHTML='<div class="bar" aria-hidden="true"><i style="flex:'+width+';background:'+tone+'"></i><i style="flex:'+(100-width)+';background:#aa90ff"></i></div><b style="color:'+tone+'">'+main+'</b> · '+t('留到下一轮 ','Carry forward ')+a9Markup(carry)+'<output>'+t('我的奖金 ','My bonus ')+a9Markup(bonus)+' A9</output>'
 const sec=BigInt(el('time').value)
 const day=sec===0n?t('结算当天','At settlement'):sec/86400n+t(' 天',' days')+(sec%86400n?' '+sec%86400n+t(' 秒',' seconds'):'')
 const sum=claim(p,bonus,sec)
 amount.innerHTML=pass?day+' · '+t('本金 ','Principal ')+a9Markup(p)+t(' + 奖金 ',' + bonus ')+a9Markup(sum-p)+' = '+a9Markup(sum)+' A9':t('没有奖金。开轮后不足 6 小时入账，退 ','No bonus. Credited less than 6 hours after opening, get back ')+a9Markup(refund(p,0))+t(' 枚。刚好满 6 小时及之后入账，退 ',' A9. Credited at hour 6 or later, get back ')+a9Markup(refund(p,21600))+' A9'
 el('time').setAttribute('aria-valuetext',day)
}
for(const btn of all('[data-day]'))btn.onclick=()=>{
 el('time').value=Number(btn.dataset.day)*86400
 draw()
}
for(const i of [...inputs,el('time'),el('hits')])i.oninput=draw
for(const id of ['reset','cap'])el(id).onclick=()=>{
 inputs.forEach((x,i)=>x.value=[id==='cap'?1200:400,200,100][i])
 el('hits').value='8';el('time').value=0;draw()
}
draw()

const plot=el('plot'), slider=el('step')
let k=130, values, points
const left=55,right=460,baseline=180
function chart(){
 const fixed=el('mode').value==='1'
 values=[start,...path(k,fixed).map(r=>r[2])]
 const last=values.length-1
 slider.max=last
 slider.value=last
 for(const b of all('[data-k]'))b.setAttribute('aria-pressed',+b.dataset.k===k)
 const x=i=>left+(right-left)*i/last
 const y=usd=>baseline-usd*134
 points=values.map((v,i)=>[x(i),y(Number(v)/1e8)])
 const curve='M'+points.join(' L')
 const ticks=Array.from({length:5},(_,i)=>Math.round(last*i/4))
 plot.innerHTML=`<defs><linearGradient id="wash" x2="0" y2="1">
 <stop stop-color="var(--lime)" stop-opacity=".32"/><stop offset="1" stop-color="var(--lime)" stop-opacity="0"/>
 </linearGradient></defs>
 ${[0,.25,.5,.75,1,1.25].map(v=>`<g class="${v===1?'threshold':''}">
 <text x="0" y="${y(v)+4}">$${v.toFixed(2)}</text>
 <path d="M${left} ${y(v)}H${right}"/></g>`).join('')}
 ${ticks.map(i=>`<text x="${x(i)}" y="205" text-anchor="middle">${i}</text>`).join('')}
 <path d="${curve} V${baseline} H${left} Z" fill="url(#wash)"/>
 <path d="${curve}" stroke="var(--lime)" stroke-linejoin="round" stroke-width="2.4" fill="none"/>
 <g id="marker"><line stroke="currentColor" stroke-dasharray="3 4" opacity=".65"/>
 <circle r="9" fill="var(--lime)" opacity=".24"/><circle r="4" fill="var(--lime)" stroke="var(--bg)" stroke-width="1.5"/></g>`
 selectStep(last)
}
function selectStep(n){
 slider.value=n
 const [x,y]=points[n], marker=el('marker')
 marker.setAttribute('transform','translate('+x+' '+y+')')
 marker.firstElementChild.setAttribute('y2',baseline-y)
 el('point').textContent=(n?t('第 '+n+' 步','Step '+n):t('起点','Start'))+' · $'+fmt(values[n],8)
 slider.setAttribute('aria-valuetext',el('point').textContent)
 el('axis').textContent=t('假设目标价','Hypothetical target')+' · USD/A9'+(el('mode').value==='1'?t(' · 固定基准',' · Fixed base'):'')
}
function pointer(event){
 const rect=plot.getBoundingClientRect()
 const position=((event.clientX-rect.left)*480/rect.width-left)/(right-left)
 const step=Math.round((values.length-1)*Math.max(0,Math.min(1,position)))
 if(step!==+slider.value)selectStep(step)
}
plot.onpointermove=plot.onpointerdown=pointer
for(const b of all('[data-k]'))b.onclick=()=>{k=+b.dataset.k;chart()}
el('mode').onchange=chart
slider.oninput=()=>selectStep(+slider.value)
chart()
