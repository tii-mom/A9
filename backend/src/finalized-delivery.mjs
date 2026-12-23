// A notification can only interrupt an idle wait. It cannot write to the ledger,
// move a cursor, supply payment fields, call runOnce or obtain a signer.
import {setTimeout as sleep} from 'node:timers/promises';
import {normalizeTonAddress} from './ton-address.mjs';
import {fullChainHash} from './presale-hotwallet.mjs';
import {pinnedWalletAddress} from './v175/address.mjs';
import {waitForDelivery} from './delivery-schedule.mjs';

const hosts = {testnet:'https://testnet.toncenter.com',mainnet:'https://toncenter.com'};
const raw = value => typeof value==='string' ? normalizeTonAddress(value) : null;
const maxFrame=256*1024;

export function retryDeadline(value, now) {
  const text=String(value ?? '').trim();
  const until=/^\d+$/.test(text) ? now+Number(text)*1000 : Date.parse(text);
  return Number.isSafeInteger(until) && until>now ? until : now+60000;
}

// Preserve the existing client's retry count and spacing. Suppress actual network
// attempts during a provider cooldown, including retries made inside one tick.
export function limitedTransport(request, clock=Date.now) {
  let until=0;
  return async (url,options)=>{
    if (clock()<until) throw Error('PROVIDER_COOLDOWN');
    const res=await request(url,options);
    if (res.status===429 || (res.status===503 && res.headers?.get('retry-after')))
      until=Math.max(until,retryDeadline(res.headers?.get('retry-after'),clock()));
    return res;
  };
}

export async function readFinalizedSSE(response, consume, signal, touch=()=>{}) {
  if (!response.ok || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')||'')) {
    await response.body?.cancel().catch(()=>{});
    throw Error('STREAM_UNAVAILABLE');
  }
  const reader=response.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  let buffer='';
  try {
    while (!signal.aborted) {
      const {done,value}=await reader.read();
      if (done || signal.aborted) break;
      touch();
      buffer+=decoder.decode(value,{stream:true});
      let match;
      while ((match=/\r?\n\r?\n/.exec(buffer))) {
        if (match.index>maxFrame) throw Error('STREAM_FRAME_LIMIT');
        const frame=buffer.slice(0,match.index);
        buffer=buffer.slice(match.index+match[0].length);
        const data=frame.split(/\r?\n/).filter(line=>line.startsWith('data:'))
          .map(line=>line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        let event;
        try { event=JSON.parse(data); } catch { continue; }
        if (!signal.aborted) consume(event);
      }
      if (buffer.length>maxFrame) throw Error('STREAM_FRAME_LIMIT');
    }
  } finally {
    signal.removeEventListener('abort',cancel);
    cancel();
    reader.releaseLock();
  }
}

// Bound both memory and extra tick rate. D1 deduplication remains authoritative
// across restarts. Only a normal dual-wallet scan may persist a payment.
export function deliveryWake({network,accounts,clock=Date.now}) {
  if (!Object.hasOwn(hosts,network)) throw Error('STREAM_NETWORK');
  const payments=new Set(accounts.filter(Boolean).map(raw));
  if (!payments.size || payments.has(null)) throw Error('STREAM_ACCOUNT');
  const seen=new Set();
  let sender,receivers=new Set(),pending=false,listener,last=-Infinity;
  function signal(){
    pending=true;
    listener?.();
  }
  function accept(event){
    if (event?.type!=='transactions' || event.finality!=='finalized' || event.emulated ||
        event.trace_incomplete || (event.network!==undefined && event.network!==network) ||
        !Array.isArray(event.transactions) || event.transactions.length>512) return false;
    let fresh=false;
    for (const tx of event.transactions) {
      const hash=fullChainHash(tx?.hash);
      if (!hash || seen.has(hash) || tx.emulated || tx.trace_incomplete || tx.aborted ||
          tx.description?.aborted || tx.in_msg?.bounced || tx.transaction_aborted ||
          (tx.finality!==undefined && tx.finality!=='finalized') ||
          !Number.isSafeInteger(tx.mc_block_seqno) || tx.mc_block_seqno<=0) continue;
      const account=raw(tx.account);
      if (!account || account!==raw(tx.in_msg?.destination) || !raw(tx.in_msg?.source)) continue;
      if (!payments.has(account) && !(receivers.has(account) && raw(tx.in_msg.source)===sender)) continue;
      seen.add(hash);
      if (seen.size>2048) seen.delete(seen.values().next().value);
      fresh=true;
    }
    if (fresh) signal();
    return fresh;
  }
  // Never advance a failed tick's cooldown or write an OK heartbeat twice in
  // the same second. An event during a tick leaves one bit for the next wait.
  function nextAt(lastTickAt){
    return pending ? Math.max(last+500,((lastTickAt||0)+1)*1000,clock()) : Infinity;
  }
  function consume(){
    pending=false;
    last=clock();
  }
  async function wait(daemon,result,{idle=daemon.config.intervalMs,signal:stop}={}){
    const healthy=result?.presale && !result.skipped && !result.presale.skipped &&
      !result.errors?.length && !result.presale.errors?.length && !daemon.state.lastError;
    if (!healthy) {
      await waitForDelivery(daemon,result,{idle,signal:stop});
      consume();
      return;
    }
    const cancel=new AbortController();
    const signal=stop ? AbortSignal.any([stop,cancel.signal]) : cancel.signal;
    let timer;
    listener=()=>{
      if (timer || signal.aborted) return;
      const delay=nextAt(daemon.state.lastTickAt)-clock();
      if (delay<=0) cancel.abort();
      else timer=setTimeout(()=>cancel.abort(),Math.min(idle,delay));
    };
    try {
      if (pending) listener();
      if (!signal.aborted) await waitForDelivery(daemon,result,{idle,signal});
    } finally {
      clearTimeout(timer);
      listener=null;
      consume();
    }
  }
  return {accept,wait,nextAt,consume,signal,
    recipients:(from,to)=>{sender=from;receivers=new Set(to);},
    accounts:[...payments]};
}

// One connection per active leader. Rotate the bounded list of buyer wallets
// after broadcasts. A missed message (including during rotation) is recoverable
// through the original scan cursors and receipt checks.
export function finalizedDelivery({network,engine,master,client,clock=Date.now,random=Math.random,
  pause=(ms,signal)=>sleep(ms,undefined,{signal}),connect}){
  const host=hosts[network];
  if (!Object.hasOwn(hosts,network) || client.testnet!==(network==='testnet') ||
      client.apiBase!==host+'/api/v2' || client.v3ApiBase!==host+'/api/v3' ||
      engine.network!==network || !raw(master) || !raw(engine.hotWalletAddress) || !raw(engine.saleWalletAddress)) return null;
  const wake=deliveryWake({network,accounts:[engine.hotWalletAddress,engine.saleWalletAddress],clock});
  const open=connect || ((url,init)=>globalThis.fetch(url,{...init,headers:{
    ...init.headers,...(client.apiKey ? {'X-API-Key':client.apiKey} : {})}}));
  let stopped=false, running, controller, watchdog, generation=0, buyers=[],sender;
  let retryAt=0, failures=0, lastOpen=-Infinity;
  const lifetime=new AbortController();
  async function pump(){
    sender=await pinnedWalletAddress({owner:engine.hotWalletAddress,jettonMaster:master});
    while (!stopped) {
      const delay=Math.max(retryAt,lastOpen+2000)-clock();
      if (delay>0) {
        await pause(Math.min(delay,2147483647),lifetime.signal);
        continue;
      }
      const rev=generation, ctrl=controller=new AbortController();
      const touch=()=>{
        clearTimeout(watchdog);
        watchdog=setTimeout(()=>ctrl.abort(),45000);
      };
      lastOpen=clock();
      try {
        touch();
        const res=await open(host+'/api/streaming/v2/sse',{
          method:'POST',redirect:'error',signal:ctrl.signal,
          headers:{accept:'text/event-stream','content-type':'application/json'},
          body:JSON.stringify({types:['transactions'],min_finality:'finalized',
            addresses:[...new Set([...wake.accounts,sender,...buyers])],
            include_address_book:false,include_metadata:false}),
        });
        if (res.status===429 || res.status===503)
          retryAt=Math.max(retryAt,retryDeadline(res.headers.get('retry-after'),clock()));
        if (stopped || ctrl.signal.aborted) {await res.body?.cancel().catch(()=>{});continue;}
        if (res.ok && /^text\/event-stream(?:;|$)/i.test(res.headers.get('content-type')||'')) {
          if (failures) wake.signal(); // gap recovery, never proof
        }
        await readFinalizedSSE(res,event=>{
          if (rev===generation && !stopped && wake.accept(event)) failures=0;
        },ctrl.signal,touch);
      } catch { /* No response bodies, wallet data or credentials in logs. */ }
      finally { clearTimeout(watchdog); }
      if (rev!==generation || stopped) continue;
      if (clock()-lastOpen>=60000) failures=0;
      failures++;
      const backoff=failures>=5 ? 120000 : Math.min(30000,2000*2**(failures-1));
      retryAt=Math.max(retryAt,clock()+backoff+Math.floor(random()*500));
    }
  }
  let refreshing=false,again=false;
  async function refresh(){
    if (refreshing) {again=true;return;}
    refreshing=true;
    try {
      const rows=await engine.repo.db.prepare(
        "SELECT recipient FROM presale_payouts WHERE kind='A9' AND status IN ('SENT','BROADCASTING','RETRY') ORDER BY created_at LIMIT 48"
      ).all();
      const owners=[...new Set(rows.results.map(row=>raw(row.recipient)).filter(Boolean))];
      const next=await Promise.all(owners.map(owner=>pinnedWalletAddress({owner,jettonMaster:master})));
      if (stopped || !sender) return;
      wake.recipients(sender,next);
      // Retain recently completed addresses until a new receiver needs a slot.
      // Never reconnect once per completed order.
      if (next.some(v=>!buyers.includes(v))) {
        buyers=[...new Set([...next,...buyers])].slice(0,48);
        generation++;
        controller?.abort();
      }
    } catch { /* Polling still verifies every payout. */ }
    finally { refreshing=false;if (again && !stopped){again=false;void refresh();} }
  }
  return {
    start(){if (!stopped && !running) running=pump().catch(()=>{});},
    stop(){stopped=true;lifetime.abort();controller?.abort();clearTimeout(watchdog);},
    wait(daemon,result,options){
      if (result?.presale?.paid || result?.queue?.openPayoutCount || result?.queue?.pendingConfirmCount ||
          result?.presale?.completed) void refresh();
      return wake.wait(daemon,result,options);
    },
  };
}
