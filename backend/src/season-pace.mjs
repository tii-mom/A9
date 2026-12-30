// All amounts here are whole A9. Isolated scenarios only, no change to the batch contract.
export const TOTAL=48000000,N=53;
// The first number is the round, the second is the cumulative percent.
// Only the timing of existing supply changes. Integer math for all reservations.
export const schedules={fresh65:[27,65,50],fresh70:[27,70,75],fresh75:[27,75,75],fresh60:[27,60,75],early65:[27,65],early72:[27,72],early78:[27,78],early84:[27,84],early60:[20,60]};
export function portion(r,mode){
 if(!Object.hasOwn(schedules,mode))return [r,N];
 const [k,p]=schedules[mode];
 return r<=k?[p*r,k*100]:[p*(N-r)+100*(r-k),100*(N-k)];
}
const weights={...Object.fromEntries(Object.keys(schedules).map(k=>[k,25])),open:null,soft:0,quarter:25,half:50,strict:100,window:null,guard:25,balanced:25,fluid:15,smooth:0,bridge:10,firm:50};
export function release(mode,r){
 if(!Number.isInteger(r)||r<1||r>N)throw Error('BAD_ROUND');
 switch(mode){
  case 'all':return 100;
  case 'linear':return Math.floor(100*r/N);
  case 'ramp':return 20+Math.floor(80*(r-1)/(N-1));
  case 'late':return Math.ceil(100*r*r/(N*N));
  case 'weeks':return Math.min(100,Math.floor(100*r/44));
  case 'steady':return Math.min(100,2*r);
  default:throw Error('BAD_RELEASE');
 }
}
export const linked=mode=>Object.hasOwn(schedules,mode)||['guard','balanced','fluid','smooth','bridge','firm'].includes(mode);
export function protect(mode,r,base,bonus,stock,spec,q,maxCards){
 if(!linked(mode)||r===N)return '';
 // For every tier the next rounds keep their share, unused inventory rolls forward.
 const wait=N-r,[part,den]=portion(r,mode),keep=n=>Math.ceil(n*(den-part)/den);
 if(base-spec.baseA9*q<keep(200000000))return 'paceBase';
 if(bonus-(spec.maxA9-spec.baseA9)*q<250000*wait)return 'floor';
 const stock0=[0,300000,49988,9999,800,80];
 const j=stock.findIndex((n,k)=>maxCards[k]>0&&n-maxCards[k]*q<keep(stock0[k]));
 return j<0?'':'paceT'+j;
}
export const ceiling=(r,mode)=>{const [part,den]=portion(r,mode);return Math.floor(TOTAL*part/den)};
export function gate(mode,r,bonus,risk,orders=0){
 if(mode==='window'&&r>10)return 'window';
 if(bonus<risk)return 'bonus';
 if(!Object.hasOwn(weights,mode))throw Error('BAD_MODE');
 const k=weights[mode];
 if(k===null||r===N)return '';
 if((mode==='guard'||Object.hasOwn(schedules,mode))&&TOTAL-bonus+risk>ceiling(r,mode)+750000)return 'paceBuffer';
 const share=schedules[mode]?.[2];
 if(share&&orders>0&&r<=27&&ceiling(r,mode)-(TOTAL-bonus)-Math.ceil(risk/4)<Math.floor(TOTAL*schedules[mode][1]*share/270000))return 'paceFirst';
 // Full order risk is always reserved against actual remaining inventory.
 // A separate pacing test closes new quotes; overshoots reduce the next tranche.
 return ceiling(r,mode)-(TOTAL-bonus)<Math.max(1,Math.ceil(risk*k/100))?'pace':'';
}
