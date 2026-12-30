// Private service bindings only. The provider supplies reconciled net units,
// never raw on-chain balance plus possibly overlapping book movements.
export function ledgerService({network,readNet,sign,now=()=>Math.floor(Date.now()/1000)}){
 if(!['testnet','mainnet'].includes(network)||typeof readNet!=='function'||typeof sign!=='function')throw Error('CONFIG')
 return {async snapshot(request){
  const {wallet,revision,nonce}=request
  if(request.network!==network||!/^0:[0-9a-f]{64}$/.test(wallet)||!Number.isSafeInteger(revision)||revision<0||
    !/^[a-f\d-]{36}$/.test(nonce))throw Error('SCOPE')
  const row=await readNet({wallet,network,revision})
  if(row?.wallet!==wallet||row.network!==network||row.revision!==revision||row.reconciled!==true||
    !Number.isSafeInteger(row.seq)||row.seq<0||!Number.isSafeInteger(row.at)||row.at>now()+3||row.at<now()-30||
    typeof row.available!=='string'||!/^(0|[1-9]\d{0,18})$/.test(row.available))throw Error('UNRECONCILED')
  const raw=JSON.stringify({purpose:'A9_NET_AVAILABLE',network,wallet,revision,nonce,reconciled:true,
    seq:row.seq,at:row.at,available:row.available})
  return {raw,signature:await sign(raw)}
 }}
}
