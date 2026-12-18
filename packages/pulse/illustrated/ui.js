const {passes,unit,fmt,start,settle,claim,refund,path}=model()
const el=id=>document.getElementById(id), all=s=>[...document.querySelectorAll(s)]
const t=(a,b)=>document.documentElement.lang==='en'?b:a
for(const a of all('.switch'))a.onclick=()=>a.hash=location.hash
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
 if(!b||b>7000000000n*unit||p<100n*unit||total<p||total>10000000000n*unit){
  flow.textContent=t('预算须大于 0 且不超过 70 亿，100 ≤ 我的本金 ≤ 总本金 ≤ 100 亿，最多 9 位小数。','Budget over 0 up to 7 billion. 100 ≤ my stake ≤ total ≤ 10 billion. Up to 9 decimals.')
  amount.textContent='—';el('time').disabled=true;return
 }
 const pass=passes(Number(el('hits').value))
 const {paid,carry,burn,bonus}=settle(b,total,p,pass?8:7)
 const width=Number((paid+burn)*10000n/b)/100
 const main = pass ? t('分给大家 ','Shared ') + fmt(paid) : t('永久销毁 ','Burned ') + fmt(burn)
 const tone=pass?'var(--lime)':'var(--risk)'
 flow.innerHTML='<div class="bar" aria-hidden="true"><i style="flex:'+width+';background:'+tone+'"></i><i style="flex:'+(100-width)+';background:#aa90ff"></i></div><b style="color:'+tone+'">'+main+'</b> · '+t('留到下一轮 ','Carry forward ')+fmt(carry)+'<output>'+t('我的奖金 ','My bonus ')+fmt(bonus)+' A9</output>'
 const sec=BigInt(el('time').value)
 const day=sec===0n?t('结算当天','At settlement'):sec/86400n+t(' 天',' days')+(sec%86400n?' '+sec%86400n+t(' 秒',' seconds'):'')
 const sum=claim(p,bonus,sec)
 amount.textContent=pass?day+' · '+t('本金 ','Principal ')+fmt(p)+t(' + 奖金 ',' + bonus ')+fmt(sum-p)+' = '+fmt(sum)+' A9':t('没有奖金。开轮后不足 6 小时入账，退 ','No bonus. Credited less than 6 hours after opening, get back ')+fmt(refund(p,0))+t(' 枚。刚好满 6 小时及之后入账，退 ',' A9. Credited at hour 6 or later, get back ')+fmt(refund(p,21600))+' A9'
 el('time').disabled=!pass
 el('time').setAttribute('aria-valuetext',day)
 el('time').parentElement.hidden=!pass
 document.querySelector('.ticks').hidden=!pass
}
for(const i of [...inputs,el('time'),el('hits')])i.oninput=draw
for(const id of ['reset','cap'])el(id).onclick=()=>{
 inputs.forEach((x,i)=>x.value=[id==='cap'?1200:400,200,100][i])
 el('hits').value='8';el('time').value=0;draw()
}
draw()
let k=130
function chart(reset){
 const fixed=el('mode').value==='1',slider=el('step')
 const values=[start,...path(k,fixed).map(r=>r[2])]
 slider.max=values.length-1
 if(reset)slider.value=slider.max
 const points=values.map((v,i)=>[35+278*i/(values.length-1),147-Number(v)/900000])
 const n=+slider.value
 for(const b of all('[data-k]'))b.setAttribute('aria-pressed',+b.dataset.k===k)
 el('plot').innerHTML=[0,.5,1].map(v=>'<text fill="currentColor" font-size="10" y="'+(150-v*100/0.9)+'">$'+v+'</text><path stroke="var(--line)" d="M35 '+(147-v*100/0.9)+'h280"/>').join('')+'<polyline fill="none" stroke="var(--lime)" stroke-width="2" points="'+points.join(' ')+'"/>'+points.map(([x,y],i)=>'<circle fill="var(--lime)" cx="'+x+'" cy="'+y+'" r="'+(n===i?5:2)+'"/>').join('')
 el('point').textContent='#'+n+' · '+(n?el('axis').textContent:t('起点','Start'))+' $'+fmt(values[n],8)+(fixed?t(' · 无法达到 $1',' · $1 unreachable'):'')
}
for(const b of all('[data-k]'))b.onclick=()=>{k=+b.dataset.k;chart(true)}
el('mode').onchange=()=>chart(true)
el('step').oninput=()=>chart(false)
chart(true)
