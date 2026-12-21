export const scale = 1000000000n;
// The preview always uses 3-digit groups and ASCII digits, even in Chinese.
export const num = value => BigInt(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g,',');

export function raw(value, places = 9) {
  if (value === undefined || value === null || value === '') return '—';
  const amount = BigInt(value);
  const base = 10n ** BigInt(places);
  const abs = amount < 0n ? -amount : amount;
  const remainder = (abs % base).toString().padStart(places,'0').replace(/0+$/, '');
  return (amount < 0n ? '−' : '') + num(abs / base) + (remainder ? '.' + remainder : '');
}

// Two places for wallet summaries only. Never round up a spendable amount.
const cent=scale/100n;
export function overview(value) {
  if(value==null || value==='')return {whole:'—',fraction:'',prefix:'',text:'—'};
  const amount=BigInt(value);
  if(amount<0n) throw new RangeError('Negative balance');
  const tiny=amount>0n && amount<cent;
  const whole=num(amount/scale);
  const fraction=String(tiny?1n:amount%scale/cent).padStart(2,'0');
  const prefix=tiny?'<':amount%cent!==0n?'≈':'';
  return {whole, fraction, prefix, text:prefix+whole+'.'+fraction};
}

// Public round statistics keep integer counts compact when no units are lost.
export function roundAmount(value) {
  const {fraction,prefix,whole,text}=overview(value);
  return !prefix && fraction==='00'?whole:text;
}

// Price inputs use the same USD E8 scale. Divide once, after multiplying the
// exact A9 quantity. Only the reference value rounds to the nearest cent.
export function usdtEstimate(amount,priceUsdE8,usdtUsdE8){
  if(typeof amount!=='bigint' || amount<0n ||
    ![priceUsdE8,usdtUsdE8].every(v=>typeof v==='string' && /^[1-9]\d*$/.test(v)))return null;
  const numerator=amount*BigInt(priceUsdE8)*100n;
  const denominator=scale*BigInt(usdtUsdE8);
  if(numerator>0n && numerator<denominator)return '<0.01 USDT';
  const cents=(numerator+denominator/2n)/denominator;
  return '≈ '+num(cents/100n)+'.'+String(cents%100n).padStart(2,'0')+' USDT';
}
export function fullAmount(value){
  const text=raw(value);
  if(text==='—') return text;
  const [whole,tail='']=text.split('.');
  return whole+'.'+tail.padEnd(9,'0');
}

export function usd(value) {
  if (value === null || value === undefined) return '—';
  const signed = BigInt(value);
  const e8 = signed < 0n ? -signed : signed;
  return (signed < 0n ? '−$' : '$') + num(e8 / 100000000n) + '.' + String(e8 % 100000000n).padStart(8,'0');
}

export function quote(amount, current, budget, early, cap) {
  const total = current + amount;
  const pool = total * cap < budget ? total * cap : budget;
  const prize = total ? pool * amount / total : 0n;
  const immediate = prize / 5n;
  return {
    prize, immediate, locked: prize - immediate,
    failLoss: amount - amount * (early ? 95n : 90n) / 100n,
    exitLoss: amount - amount * 85n / 100n
  };
}

// Cumulative unlock includes any previously claimed reward, never principal.
export function releasedAt(bill, seconds) {
  const span=BigInt(bill.vestingSeconds);
  const elapsed=BigInt(Math.max(0,Math.min(bill.vestingSeconds,Math.trunc(seconds))));
  const unlocked=BigInt(bill.immediateRewardRaw)+BigInt(bill.vestingPrincipalRaw)*elapsed/span;
  return {unlocked, remaining:BigInt(bill.totalRewardRaw)-unlocked};
}

// Presentation only. This self-contained function also runs in the SRI-pinned
// paper reader. Quotes, signed amounts, GRAM and E8 prices never pass through it.
export function a9Display(value) {
  if (value==null || value==='') return {text:'—',exact:''};
  const n=BigInt(value);
  if (n<0n) throw new RangeError('Negative A9 amount');
  const digits=String(n).padStart(10,'0');
  const whole=digits.slice(0,-9).replace(/\B(?=(\d{3})+(?!\d))/g,',');
  const tail=digits.slice(-9);
  const fraction=tail.slice(0,2).replace(/0+$/,'');
  const prefix=/[1-9]/.test(tail.slice(2)) ? '≈' : '';
  const text=n>0n && n<10000000n ? '<0.01' : prefix+whole+(fraction?'.'+fraction:'');
  return {text,exact:whole+'.'+tail+' A9'};
}

// Each bill row carries its exact amount as an independent tooltip.
export function a9Line(value) {
  const {text,exact}=a9Display(value);
  return [exact ? text+' A9' : text,exact];
}

export function a9Markup(value) {
  const {text,exact}=a9Display(value);
  return exact ? '<span title="'+exact+'">'+text.replace('<','&lt;')+'</span>' : text;
}
