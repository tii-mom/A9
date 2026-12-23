// Optional private, one-shot order change notification. The in-process binding
// is for isolated integration only. Never treat a signal as a snapshot.
export const WAIT_MS=3000;
export function deliveryVersion(o) {
  if (o.status==='PENDING_PAYMENT') return 1;
  if (o.status==='PAYMENT_CONFIRMED') return 2;
  if (o.status==='PAYOUT_PENDING' || o.status==='PAYOUT_SENT') return 3;
  if (o.status==='COMPLETED') return o.cardDeliveryStatus==='DONE' ? 5 : 4;
  return 0;
}

export function deliveryBinding(env){
  const binding=env.A9_DELIVERY_SIGNAL;
  return env.A9_DELIVERY_WAIT_V2==='1' && typeof binding?.listen==='function'
    && typeof binding?.notify==='function' ? binding : null;
}

export function isolatedOrderSignals({limit=128}={}){
  const waits=new Map();
  let count=0;
  return {
    listen(key){
      const set=waits.get(key) || new Set();
      if (set.size>=2 || count>=limit) return null;
      let release;
      const ready=new Promise(resolve=>{release=resolve;});
      function finish(){
        if (!set.delete(finish)) return;
        count--;
        if (!set.size) waits.delete(key);
        release();
      }
      count++;
      set.add(finish);
      waits.set(key,set);
      return {ready,close:finish};
    },
    notify(key){for(const finish of waits.get(key)||[]) finish();},
    size:()=>count,
  };
}

// Listen before the second snapshot so an update in the subscribe gap is not
// lost. The route reauthenticates and reads D1 again before returning anything.
export async function waitForOrder(binding,key,version,lookup){
  let slot,timer;
  try{
    slot=binding.listen(key);
    if (!slot) return false;
    if (deliveryVersion(await lookup())===version) {
      await Promise.race([slot.ready,new Promise(resolve=>{timer=setTimeout(resolve,WAIT_MS);})]);
    }
    return true;
  } catch {return false;}
  finally {clearTimeout(timer);try{slot?.close();}catch{}}
}
