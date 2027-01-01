import {createSession, signerGuard, sendReviewed} from './session.js';
export {requireThat, mainnetKey, friendlyWallet, shortWallet} from './session.js';

export function privateClient(options) {
  return createSession(options);
}

export async function reviewAndSend({client, wallet, current, send, intent, nowSec}) {
  const assertConnected = signerGuard(client,wallet,current);
  assertConnected();
  await client.check(wallet);
  return sendReviewed(client,wallet,intent,assertConnected,send,null,nowSec);
}
