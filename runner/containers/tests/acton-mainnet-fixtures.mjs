// Host side only. Generate disposable fixtures with the pinned TON SDK, independent
// of Acton. The container receives them via stdin, never argv, disk or an image layer.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { deriveWallet } from '../../../operations/lib/ton-wallet-signer.mjs';

const require = createRequire(new URL('../../../.github/ci-tools/package.json', import.meta.url));
const { mnemonicNew } = require('@ton/crypto');
const { WalletContractV5R1 } = require('@ton/ton');
const args = process.argv.slice(2);
if (args[0] !== 'run' || !args.includes('--read-only') || !args.includes('--network')
    || args[args.indexOf('--network') + 1] !== 'none') throw Error('OFFLINE_DOCKER_REQUIRED');

const fixtures = [];
for (const kind of ['v3r2','v4r2','v5r1']) {
  const words = await mnemonicNew();
  const wallet = await deriveWallet({ mnemonic:words, version:kind, workchain:0 });
  wallet.secretKey.fill(0);
  const item = {kind, mnemonic:words.join(' '), owner:wallet.address, raw:wallet.raw};
  if (kind === 'v5r1') {
    if (wallet.walletId.networkGlobalId !== -239) throw Error('MAINNET_SDK_REQUIRED');
    item.testRaw = WalletContractV5R1.create({ workchain:0, publicKey:wallet.publicKey,
      walletId:{ ...wallet.walletId, networkGlobalId:-3 } }).address.toRawString();
    if (item.testRaw === item.raw) throw Error('SUBWALLET_COLLISION');
  }
  fixtures.push(item);
}
const result = spawnSync('docker', args, { input:JSON.stringify(fixtures), timeout:180000 });
// Never forward assertion diagnostics or subprocess output containing fixture data.
const status = result.stdout?.toString().trim() || '';
for (const line of status.split('\n')) {
  if (/^(PASS|FAIL) v[345]r[12] [a-z-]+$/.test(line)) console.log(line);
}
if (result.status !== 0 || fixtures.some(f => !status.includes('PASS '+f.kind+' complete'))) {
  process.exitCode = 1;
}
