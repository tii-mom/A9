// Offline synthetic payout adapter. Indexer/chain proof itself is covered in
// a9-payout-recipient-receipt.test.mjs, never mocked in the deployed reader.
import { createHash } from 'node:crypto';
import { addressKey } from '../../src/ton-address.mjs';

export function confirmedA9Fixture(payout, seller, {
  chainId = '-3',
  master = '0:' + 'a2'.repeat(32),
} = {}) {
  const hash = label => createHash('sha256').update(label + ':' + payout.queryId).digest('hex');
  if (payout.kind === 'REFUND') return { state: 'CONFIRMED', txHash: hash('refund-recipient'), scanComplete: true };
  const txHash = hash('a9-recipient');
  return { state: 'CONFIRMED', txHash, matchedQueryId: String(payout.queryId), scanComplete: true,
    a9Receipt: { chainId, master: addressKey(master), senderOwner: addressKey(seller),
      recipientOwner: addressKey(payout.recipient), senderWallet: '0:' + hash('sender-wallet'),
      recipientWallet: '0:' + hash('recipient-wallet'), amountRaw: String(payout.amount),
      queryId: String(payout.queryId), messageHash: hash('a9-message'),
      senderTxHash: hash('a9-sender'), recipientTxHash: txHash },
  };
}
