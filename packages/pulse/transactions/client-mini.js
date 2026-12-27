import {createSession, requireThat, mainnetKey, now} from './session.js';
export {requireThat, mainnetKey, friendlyWallet, shortWallet} from './session.js';

export function privateClient(options) {
  return createSession(options);
}

export async function reviewAndSend({client, wallet, current, send, intent}) {
  const assertConnected = () => {
    const account = current();
    requireThat(account?.chain === '-239' && mainnetKey(account.address) === wallet, 'SESSION_CHANGED');
  };
  assertConnected();
  await client.check(wallet);
  assertConnected();
  const tx = intent.transaction;
  const payload = JSON.stringify(intent);
  const reviewed = await client.post('/api/wallet/signing-review',intent);
  requireThat(reviewed?.intentId && reviewed.expiresAt === tx.validUntil && tx.validUntil > now() &&
    (intent.action !== 'presale' || reviewed.intentId === 'web17-pay:' + intent.refId) &&
    payload === JSON.stringify(intent), 'SIGNING_ORDER_RECHECK_REQUIRED');
  assertConnected();
  const submitted = await send({...tx,from:wallet,network:'-239'});
  requireThat(submitted?.boc, 'SUBMISSION_UNKNOWN');
}
