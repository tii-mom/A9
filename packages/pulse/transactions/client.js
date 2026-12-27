import {createSession, requireThat, mainnetKey, friendlyWallet, now} from './session.js';
export {requireThat, mainnetKey, friendlyWallet, shortWallet} from './session.js';

const direct = {
  path:continuity=>'/api/auth/session?directCheck='+continuity.nonce,
  validate(session,continuity) {
    const tag=session.directSessionCheck;
    requireThat(typeof tag==='string' && /^[a-f0-9]{64}$/.test(tag) &&
      (continuity.tag===undefined || tag===continuity.tag),'SESSION_CHANGED');
    continuity.tag=tag;
  },
};

export function privateClient(options) {
  return createSession(options,direct);
}

export async function reviewAndSend({client, wallet, current, send, intent, strictReview = false, continuity, prepareDirect}) {
  const assertConnected = () => {
    const account = current();
    requireThat(account?.chain === '-239' && mainnetKey(account.address) === wallet, 'SESSION_CHANGED');
  };
  assertConnected();
  if (prepareDirect) {
    // No reusable checked state. Accept only the one authenticated read for
    // this preparation. The independent post-review session probe stays last.
    requireThat(strictReview && !intent && /^[a-f0-9]{32}$/.test(continuity?.nonce) &&
      /^[a-f0-9]{64}$/.test(continuity?.tag), 'SESSION_CHANGED');
    let checkedId;
    intent = await prepareDirect({get: async path => {
      requireThat(!checkedId && /^\/api\/presale\/delivery\/[a-f0-9]{32}$/.test(path), 'SESSION_CHANGED');
      const order = await client.get(path+'?directCheck='+continuity.nonce);
      requireThat(order?.directSessionCheck === continuity.tag && order.network === 'mainnet' &&
        mainnetKey(order.walletAddress) === wallet && order.checkoutQuoteVersion === 3 &&
        path === '/api/presale/delivery/'+order.orderId, 'SESSION_CHANGED');
      checkedId = order.orderId;
      return order;
    }});
    requireThat(checkedId && intent?.action === 'presale' && intent.refId === checkedId &&
      /^[a-f0-9]{64}$/.test(intent.startProof), 'SIGNING_ORDER_RECHECK_REQUIRED');
  } else {
    await client.check(wallet,continuity);
  }
  assertConnected();
  const tx = intent.transaction;
  const payload = JSON.stringify(intent);
  let reviewed;
  try { reviewed = await client.post('/api/wallet/signing-review',intent); }
  catch (error) {
    if (strictReview && ['API_UNAVAILABLE','TIMEOUT','RATE_LIMITED'].includes(error?.code))
      throw Object.assign(error,{code:'SIGNING_REVIEW_UNKNOWN'});
    throw error;
  }
  requireThat(reviewed?.intentId && reviewed.expiresAt === tx.validUntil && tx.validUntil > now() &&
    (intent.action !== 'presale' || reviewed.intentId === 'web17-pay:' + intent.refId) &&
    payload === JSON.stringify(intent), 'SIGNING_ORDER_RECHECK_REQUIRED');
  assertConnected();
  if (strictReview && intent.startProof) {
    await client.check(wallet,continuity);
    const receipt = await client.get('/api/presale/delivery/'+intent.refId+'?review=1');
    requireThat(receipt?.reviewBound===true && receipt.orderId===intent.refId &&
      receipt.quoteState==='LOCKED' && receipt.checkoutQuoteVersion===3 && receipt.paymentAvailable===false &&
      tx.messages?.length===1 && friendlyWallet(receipt.payTo)===tx.messages[0].address && receipt.payTonNano===tx.messages[0].amount &&
      receipt.status==='PENDING_PAYMENT' && mainnetKey(receipt.walletAddress)===wallet,'SIGNING_ORDER_RECHECK_REQUIRED');
    assertConnected();
    requireThat(tx.validUntil > now() && payload === JSON.stringify(intent),'SIGNING_ORDER_RECHECK_REQUIRED');
  }
  const submitted = await send({...tx,from:wallet,network:'-239'});
  requireThat(submitted?.boc, 'SUBMISSION_UNKNOWN');
}
