export function model(){
 const unit=1000000000n, start=116000n, duration=1209600n
 function base(round,twap){
   if(round===1 && twap===0n)return start
   if(twap<=0n)throw Error('TWAP')
   return twap
 }
 function path(k,fixed=false){
   let p=start, rows=[]
   for(let i=1;i<=26;i++){
     const b=fixed?start:p
     p=b*BigInt(k)/100n
     rows.push([i,b,p])
     if(p>=100000000n)break
   }
   return rows
 }
 function budget(left,used,carry){return (used>=2435?0n:left/BigInt(2435-used))+carry}
 const passes=hits=>hits>=8
 function settle(b,t,p,hits,abort=false){
   if(!t||abort)return {restore:b,slot:0,refund:p}
   let pass=passes(hits),paid=pass?(b<t*5n?b:t*5n):0n,burn=pass?0n:(b+1n)/2n
   return {paid,burn,carry:b-paid-burn,bonus:paid*p/t,slot:1}
 }
 function refund(p,seconds){return p*(seconds<21600?95n:90n)/100n}
 function claim(p,r,s,processed=0n){
   let now=r/5n
   return p+now+(r-now)*(s>duration?duration:s)/duration-processed
 }
 function fmt(v,d=9){let a=String(v).padStart(d+1,'0'),f=a.slice(-d);if(d===9)f=f.replace(/0+$/,'');return BigInt(a.slice(0,-d)).toLocaleString('en-US')+(f?'.'+f:'')}
 return {passes,unit,start,base,path,budget,settle,refund,claim,fmt}
}
