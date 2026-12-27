const {passes,unit,fmt,start,settle,claim,refund,path}=model()
const el=id=>document.getElementById(id), all=s=>[...document.querySelectorAll(s)]
const t=(a,b)=>document.documentElement.lang==='en'?b:a
for(const a of all('.switch'))a.onclick=()=>a.hash=location.hash

const topics=all('#paper-toc a').map(link=>({link,section:el(link.hash.slice(1))}))
const progress=el('progress'), chapter=el('chapter')
let active,frame
function track(){
 frame=null
 const max=document.documentElement.scrollHeight-innerHeight
 const fraction=Math.min(1,Math.max(0,scrollY/Math.max(1,max)))
 let current=topics.at(-1)
 if(fraction<1){
  const top=innerHeight*.26
  for(const topic of topics){
   if(topic!==topics[0]&&topic.section.getBoundingClientRect().top>top)break
   current=topic
  }
 }
 progress.style.transform='scaleX('+fraction+')'
 if(active===current)return
 active?.link.removeAttribute('aria-current')
 current.link.setAttribute('aria-current','location')
 chapter.dataset.number=current.link.firstChild.textContent
 chapter.textContent=chapter.dataset.number+'   /   '+current.link.lastChild.textContent
 active=current
}
function sync(){frame??=requestAnimationFrame(track)}
for(const event of ['scroll','resize','pageshow'])window.addEventListener(event,sync,{passive:true})
if(window.ResizeObserver)new ResizeObserver(sync).observe(document.body)
sync()

// Keep the figures fully readable before script execution. Only decorate
// each diagram on its first visit, including diagrams in closed details.
if(window.IntersectionObserver){
 const reveal=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting} of entries)if(isIntersecting){
   target.classList.add('seen')
   reveal.unobserve(target)
  }
 })
 for(const node of all('.story-graphic,.compare,.days,#plot,.split'))reveal.observe(node)
}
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
const legends=all('#model .legend')
for(const b of legends){
 b.setAttribute('aria-pressed',b===legends[0])
 b.onclick=()=>{
  if(b.getAttribute('aria-pressed')==='true')return
  for(const item of legends)item.setAttribute('aria-pressed',item===b)
  el('pct').textContent=b.dataset.pct+'%'
  el('pool').textContent=b.dataset.name
 }
}
const inputs=all('input[inputmode]')
const days=all('[data-day]'),time=el('time'),hits=el('hits'),amount=el('amount')
function fill(input){
 input.style.setProperty('--fill',100*input.valueAsNumber/Number(input.max)+'%')
}
function raw(s){
 if(!/^\d{1,11}(\.\d{1,9})?$/.test(s))return 0n
 const [a,b='']=s.split('.')
 return BigInt(a+b.padEnd(9,'0'))
}
// The distribution depends on the deposits, not on the selected day.
// Dragging the time slider only updates the vested amount.
let stake,reward
function elapsed(seconds){
 if(!seconds)return t('结算当天','At settlement')
 const day=Math.floor(seconds/86400),hour=Math.floor(seconds/3600)%24,minute=Math.floor(seconds/60)%60,second=seconds%60
 return [
  day&&day+t(' 天',day===1?' day':' days'),
  hour&&hour+t(' 小时',' h'),
  minute&&minute+t(' 分',' min'),
  second&&second+t(' 秒',' s')
 ].filter(Boolean).join(' ')
}
function showDay(){
 for(const btn of days)btn.setAttribute('aria-pressed',!time.disabled&&+btn.dataset.day*86400===time.valueAsNumber)
 fill(time)
 if(time.disabled){time.removeAttribute('aria-valuetext');return}
 const day=elapsed(time.valueAsNumber)
 const sum=claim(stake,reward,BigInt(time.value))
 amount.innerHTML=day+' · '+t('本金 ','Principal ')+a9Markup(stake)+t(' + 奖金 ',' + bonus ')+a9Markup(sum-stake)+' <strong>= '+a9Markup(sum)+' A9</strong>'
 time.setAttribute('aria-valuetext',day)
}
function draw(){
 const [b,total,p]=inputs.map(i=>raw(i.value))
 const flow=el('flow'),pass=passes(Number(hits.value))
 const invalid=[!b||b>7000000000n*unit,total<100n*unit||total>10000000000n*unit,p<100n*unit||p>total]
 inputs.forEach((input,i)=>input.setAttribute('aria-invalid',invalid[i]))
 const invalidInput=invalid.some(Boolean)
 time.disabled=!pass||invalidInput
 time.parentElement.hidden=!pass
 document.querySelector('.ticks').hidden=!pass
 for(const btn of days)btn.disabled=time.disabled
 if(time.disabled)showDay()
 if(invalidInput){
  flow.textContent=invalid[0]?t('这轮奖金要大于 0，最多 70 亿。','Enter a reward above zero, up to 7 billion.')
   :invalid[1]?t('大家合计至少 100，最多 100 亿。','Total stakes must be between 100 and 10 billion.')
   :t('你至少要放入 100，且不能超过大家的总数。','Enter at least 100, no more than the total stake.')
  flow.textContent+=t('小数点后最多 9 位。',' Use up to 9 decimal places.')
  amount.textContent='—';return
 }
 const {paid,carry,burn,bonus}=settle(b,total,p,pass?8:7)
 const width=Number((paid+burn)*10000n/b)/100
 const main = pass ? t('分给大家 ','Shared ') + a9Markup(paid) : t('永久销毁 ','Burned ') + a9Markup(burn)
 const tone=pass?'var(--lime)':'var(--risk)'
 flow.innerHTML='<div class="bar" aria-hidden="true"><i style="flex:'+width+';background:'+tone+'"></i><i style="flex:'+(100-width)+';background:var(--sky)"></i></div><b style="color:'+tone+'">'+main+'</b> · '+t('留到下一轮 ','Save for next round ')+a9Markup(carry)+'<output>'+t('我的奖金 ','My bonus ')+a9Markup(bonus)+' A9</output>'
 if(pass){
  stake=p
  reward=bonus
  showDay()
 }else amount.innerHTML=t('没有奖金。开轮后不足 6 小时入账，退 ','No bonus. Credited less than 6 hours after opening, get back ')+a9Markup(refund(p,0))+t(' 枚。刚好满 6 小时及之后入账，退 ',' A9. Credited at hour 6 or later, get back ')+a9Markup(refund(p,21600))+' A9'
}
for(const btn of days)btn.onclick=()=>{
 time.value=Number(btn.dataset.day)*86400
 showDay()
}
time.oninput=showDay
for(const i of [...inputs,hits])i.oninput=draw
for(const id of ['reset','cap'])el(id).onclick=()=>{
 inputs.forEach((x,i)=>x.value=[id==='cap'?1200:400,200,100][i])
 hits.value='8';time.value=0;draw()
}
draw()

const plot=el('plot'), slider=el('step'), mode=el('mode')
let k=130, values, points, width, left, right
const baseline=178
function chart(){
 const fixed=mode.value==='1'
 values=[start,...path(k,fixed).map(r=>r[2])]
 slider.max=values.length-1
 slider.value=slider.max
 for(const b of all('[data-k]'))b.setAttribute('aria-pressed',+b.dataset.k===k)
 // A fixed starting price produces a horizontal line. Show the cents at a
 // readable scale, and explicitly identify the scale change beside the plot.
 el('axis').textContent=t('假设目标价','Hypothetical target')+' · USD/A9'+(fixed?t(' · 固定起价，放大到 $0.00250',' · Fixed base, zoomed to $0.00250'):'')
 plotPoints()
}
function plotPoints(){
 const fixed=mode.value==='1', last=values.length-1
 width=Math.max(240,plot.clientWidth)
 left=fixed?65:49
 right=width-15
 plot.setAttribute('viewBox','0 0 '+width+' 212')
 const x=i=>left+(right-left)*i/last
 const ceiling=fixed?250000:125000000
 const y=v=>baseline-v*164/ceiling
 points=values.map((v,i)=>[x(i),y(Number(v))])
 const curve='M'+points.join(' L')
 const ticks=Array.from({length:5},(_,i)=>Math.round(last*i/4))
 plot.innerHTML=`<defs><linearGradient id="wash" x2="0" y2="1">
 <stop stop-color="var(--lime)" stop-opacity=".32"/><stop offset="1" stop-color="var(--lime)" stop-opacity="0"/>
 </linearGradient></defs>
 ${[0,1,2,3,4,5].map(i=>{
   const row=i*ceiling/5
   return `<g class="${!fixed&&i===4?'threshold':''}">
   <text x="0" y="${y(row)+4}">$${(row/1e8).toFixed(fixed?5:2)}</text>
   <path d="M${left} ${y(row)}H${right}"/></g>`
 }).join('')}
 ${ticks.map(i=>`<text x="${x(i)}" y="205" text-anchor="middle">${i}</text>`).join('')}
 <path d="${curve} V${baseline} H${left} Z" fill="url(#wash)"/>
 <path class="trace" pathLength="1" d="${curve}" stroke="var(--lime)" stroke-linejoin="round" stroke-width="2.4" fill="none"/>
 <g id="marker"><line stroke="currentColor" stroke-dasharray="3 4" opacity=".65"/>
 <circle class="pulse-dot" r="10" fill="var(--lime)" opacity=".24"/><circle r="4" fill="var(--lime)" stroke="var(--bg)" stroke-width="1.5"/></g>`
 selectStep(slider.valueAsNumber)
}
function selectStep(n){
 slider.value=n
 fill(slider)
 const [x,y]=points[n], marker=el('marker')
 marker.setAttribute('transform','translate('+x+' '+y+')')
 marker.firstElementChild.setAttribute('y2',baseline-y)
 el('point').textContent=(n?t('第 '+n+' 步','Step '+n):t('起点','Start'))+' · $'+fmt(values[n],8)
 slider.setAttribute('aria-valuetext',el('point').textContent)
}
function pointer(event){
 const rect=plot.getBoundingClientRect()
 const position=((event.clientX-rect.left)*width/rect.width-left)/(right-left)
 const step=Math.round((values.length-1)*Math.max(0,Math.min(1,position)))
 if(step!==slider.valueAsNumber)selectStep(step)
}
plot.onpointermove=plot.onpointerdown=pointer
for(const b of all('[data-k]'))b.onclick=()=>{k=+b.dataset.k;chart()}
mode.onchange=chart
slider.oninput=()=>selectStep(slider.valueAsNumber)
chart()
if(window.ResizeObserver)new ResizeObserver(()=>{
 if(width!==Math.max(240,plot.clientWidth))plotPoints()
}).observe(plot)
