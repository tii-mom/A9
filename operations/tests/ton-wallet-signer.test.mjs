// Offline tests for operations/lib/ton-wallet-signer.mjs — no network, no real wallets, no assets.
//
// 仅测试用（TEST ONLY）：下面两组 24 词助记词在每次运行测试时由 @ton/crypto 的 mnemonicNew(24)
// 在本地随机生成，只用于离线测试。它们从未用于任何真实钱包，不会广播、不会写入磁盘，也不会被
// 测试打印；测试中也不存在任何真实资产或网络请求。
//
// The tests load @ton/ton and @ton/crypto through the pinned .github/ci-tools/package.json manifest
// (the same manifest the library falls back to), so they also prove that a bare repository root
// checkout works without installing TON dependencies at the root.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUPPORTED_WALLET_VERSIONS,
  TonWalletSignerError,
  addressEquals,
  buildSignedExternalTransfer,
  deriveWallet,
  parseMnemonic,
  toRawAddress,
  verifySignedExternalTransfer,
} from '../lib/ton-wallet-signer.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const requireFromCiTools = createRequire(join(REPO_ROOT, '.github/ci-tools/package.json'));
const {
  Address,
  Cell,
  SendMode,
  WalletContractV3R2,
  WalletContractV4,
  WalletContractV5R1,
  beginCell,
  contractAddress,
  loadMessage,
  loadMessageRelaxed,
  loadOutList,
  storeMessage,
} = requireFromCiTools('@ton/ton');
const { mnemonicNew, mnemonicValidate, signVerify } = requireFromCiTools('@ton/crypto');

// ---------------------------------------------------------------------------
// Throwaway test fixtures (generated fresh on every run; TEST ONLY)
// ---------------------------------------------------------------------------

const TEST_ONLY_MNEMONIC_WORDS = await mnemonicNew(24);
const TEST_ONLY_MNEMONIC = TEST_ONLY_MNEMONIC_WORDS.join(' ');
const TEST_ONLY_OTHER_MNEMONIC_WORDS = await mnemonicNew(24);
const TEST_ONLY_OTHER_MNEMONIC = TEST_ONLY_OTHER_MNEMONIC_WORDS.join(' ');

assert.equal(await mnemonicValidate(TEST_ONLY_MNEMONIC_WORDS), true, 'test fixture mnemonic must be valid');
assert.equal(await mnemonicValidate(TEST_ONLY_OTHER_MNEMONIC_WORDS), true, 'test fixture mnemonic must be valid');

const walletV4R2 = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC, version: 'v4r2' });
const walletV5R1 = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC_WORDS, version: 'v5r1' });
const walletV3R2 = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC, version: 'v3r2' });
const OTHER_WALLET = await deriveWallet({ mnemonic: TEST_ONLY_OTHER_MNEMONIC, version: 'v4r2' });

const WALLETS = { v4r2: walletV4R2, v5r1: walletV5R1, v3r2: walletV3R2 };

// Mainnet wallet id values as documented by @ton/ton's WalletV5R1WalletId:
//   global_id -239 ^ client context (0x80000000 | workchain<<23 | version<<15 | subwallet)
const EXPECTED_V5R1_MAINNET_WALLET_ID = (-239 ^ -2147483648) >>> 0; // 2147483409 for workchain 0
const EXPECTED_V4R2_WALLET_ID = 698983191;
const EXPECTED_MODES = {
  v4r2: { layout: 'front', sendMode: SendMode.PAY_GAS_SEPARATELY, walletId: EXPECTED_V4R2_WALLET_ID, kind: 'WalletContractV4' },
  v5r1: {
    layout: 'tail',
    sendMode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS,
    walletId: EXPECTED_V5R1_MAINNET_WALLET_ID,
    kind: 'WalletContractV5R1',
  },
  v3r2: { layout: 'front', sendMode: SendMode.PAY_GAS_SEPARATELY, walletId: EXPECTED_V4R2_WALLET_ID, kind: 'WalletContractV3R2' },
};

const RECIPIENT_RAW = `0:${'22'.repeat(32)}`;
const RECIPIENT_OTHER_RAW = `0:${'33'.repeat(32)}`;
const PAYMENT_TIMEOUT = 2000000000; // fixed Unix seconds, well inside uint32 and the future
const PAYMENT_VALUE = '1500000000'; // 1.5 TON in nanoTON
const BODY_CELL = beginCell().storeUint(0xa9a9a9a9, 32).storeStringTail('a9 v17.5 offline transfer test body').endCell();
const BODY_BOC64 = BODY_CELL.toBoc().toString('base64');
const BODY_CELL_ALT = beginCell().storeUint(0xa9a9a9a9, 32).storeStringTail('a9 v17.5 offline transfer test body (alt)').endCell();
const BODY_ALT_BOC64 = BODY_CELL_ALT.toBoc().toString('base64');

const SENTINEL_WORD = 'a9sentinelnotatonword';
const ONE_WORD_SENTINELS = Array.from({ length: 24 }, (_, index) => `${SENTINEL_WORD}${index}x`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isSignerError(code) {
  return (error) => {
    assert.ok(
      error instanceof TonWalletSignerError,
      `expected TonWalletSignerError, got ${error?.name}: ${error?.message}`,
    );
    assert.equal(error.code, code, `expected code ${code}, got ${error.code} (${error.message})`);
    return true;
  };
}

async function captureRejection(fn) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, 'expected the operation to reject');
  return error;
}

function assertNoMnemonicLeak(error, mnemonicWords = TEST_ONLY_MNEMONIC_WORDS) {
  const text = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify({ code: error.code, message: error.message })}`;
  assert.equal(text.includes(mnemonicWords.join(' ')), false, 'error must not contain the full mnemonic');
  for (let index = 0; index + 2 < mnemonicWords.length; index += 1) {
    const run = mnemonicWords.slice(index, index + 3).join(' ');
    assert.equal(text.includes(run), false, `error must not contain mnemonic words at positions ${index}..${index + 2}`);
  }
}

function assertNoSecretKeyLeak(error, secretKey) {
  const text = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify({ code: error.code, message: error.message })}`;
  const hex = secretKey.toString('hex');
  const base64 = secretKey.toString('base64');
  assert.equal(text.includes(hex), false, 'error must not contain the secret key hex');
  assert.equal(text.includes(hex.slice(0, 24)), false, 'error must not contain a secret key prefix');
  assert.equal(text.includes(base64), false, 'error must not contain the secret key base64');
  assert.equal(text.includes(base64.slice(0, 16)), false, 'error must not contain a secret key base64 prefix');
}

function buildTransfer(wallet, overrides = {}) {
  return buildSignedExternalTransfer({
    wallet,
    secretKey: wallet.secretKey,
    seqno: 0,
    deployed: false,
    to: RECIPIENT_RAW,
    valueNano: PAYMENT_VALUE,
    bodyBoc64: BODY_BOC64,
    timeout: PAYMENT_TIMEOUT,
    ...overrides,
  });
}

function parseExternalMessage(bocBase64) {
  const roots = Cell.fromBoc(Buffer.from(bocBase64, 'base64'));
  assert.equal(roots.length, 1, 'external message BOC must contain exactly one root cell');
  const root = roots[0];
  return { root, message: loadMessage(root.beginParse()) };
}

function rebuildExternalMessage(bocBase64, mutate) {
  const { message } = parseExternalMessage(bocBase64);
  const changed = mutate({
    info: { ...message.info },
    init: message.init,
    body: message.body,
  });
  return beginCell().store(storeMessage(changed)).endCell().toBoc().toString('base64');
}

function flipBitInCell(cell, bitIndex) {
  const totalBits = cell.bits.length;
  assert.ok(bitIndex >= 0 && bitIndex < totalBits, 'bit index must be inside the cell');
  const bits = cell.beginParse().loadBits(totalBits);
  const builder = beginCell();
  for (let index = 0; index < totalBits; index += 1) {
    builder.storeBit(index === bitIndex ? !bits.at(index) : bits.at(index));
  }
  for (const ref of cell.refs) builder.storeRef(ref);
  return builder.endCell();
}

// Independent (test-side) signature split: v5r1 signs prefix + signature at the tail; v4r2/v3r2
// sign the signature at the front followed by the signing message.
function splitSignedBody(body, version) {
  const totalBits = body.bits.length;
  assert.ok(totalBits >= 512, 'signed body must contain at least a 512-bit signature');
  if (version === 'v5r1') {
    const slice = body.beginParse();
    const prefixBits = slice.loadBits(totalBits - 512);
    const signature = slice.loadBuffer(64);
    const builder = beginCell().storeBits(prefixBits);
    for (const ref of body.refs) builder.storeRef(ref);
    return { signature, dataCell: builder.endCell() };
  }
  const slice = body.beginParse();
  const signature = slice.loadBuffer(64);
  return { signature, dataCell: beginCell().storeSlice(slice).endCell() };
}

// Independently parse the signed wallet request and its single internal transfer message so the
// test checks the actual on-wire fields, not just the builder's return values.
function readSignedTransfer(wallet, transferBody) {
  const { signature, dataCell } = splitSignedBody(transferBody, wallet.version);
  assert.equal(
    signVerify(dataCell.hash(), signature, wallet.publicKey),
    true,
    `${wallet.version}: signature must verify over the test-side signed data cell`,
  );
  const slice = dataCell.beginParse();
  let walletId;
  let timeout;
  let seqno;
  let actionMode;
  let outMsg;
  if (wallet.version === 'v5r1') {
    assert.equal(slice.loadUint(32), 0x7369676e, 'v5r1 external request auth prefix must be "sign"');
    walletId = slice.loadInt(32);
    timeout = slice.loadUint(32);
    seqno = slice.loadUint(32);
    const outListRef = slice.loadMaybeRef();
    assert.ok(outListRef, 'v5r1 signed request must carry an out-list ref');
    assert.equal(slice.loadBit(), false, 'v5r1 test transfer must not carry extended actions');
    assert.equal(slice.remainingBits, 0);
    assert.equal(slice.remainingRefs, 0);
    const actions = loadOutList(outListRef.beginParse());
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'sendMsg');
    actionMode = actions[0].mode;
    outMsg = actions[0].outMsg;
  } else if (wallet.version === 'v4r2') {
    walletId = slice.loadUint(32);
    timeout = slice.loadUint(32);
    seqno = slice.loadUint(32);
    assert.equal(slice.loadUint(8), 0, 'v4r2 extended action type must be sendMsg (0)');
    actionMode = slice.loadUint(8);
    const messageCell = slice.loadRef();
    assert.equal(slice.remainingBits, 0);
    assert.equal(slice.remainingRefs, 0);
    outMsg = loadMessageRelaxed(messageCell.beginParse());
  } else {
    walletId = slice.loadUint(32);
    timeout = slice.loadUint(32);
    seqno = slice.loadUint(32);
    actionMode = slice.loadUint(8);
    const messageCell = slice.loadRef();
    assert.equal(slice.remainingBits, 0);
    assert.equal(slice.remainingRefs, 0);
    outMsg = loadMessageRelaxed(messageCell.beginParse());
  }
  return { signature, dataCell, walletId, timeout, seqno, actionMode, outMsg };
}

// ---------------------------------------------------------------------------
// 1. Public API surface + mnemonic parsing
// ---------------------------------------------------------------------------

test('exports the supported versions and parses 24-word mnemonics from strings and arrays', () => {
  assert.deepEqual([...SUPPORTED_WALLET_VERSIONS], ['v4r2', 'v5r1', 'v3r2']);
  assert.ok(Object.isFrozen(SUPPORTED_WALLET_VERSIONS));

  const fromString = parseMnemonic(TEST_ONLY_MNEMONIC);
  const fromArray = parseMnemonic(TEST_ONLY_MNEMONIC_WORDS);
  assert.deepEqual([...fromString], TEST_ONLY_MNEMONIC_WORDS);
  assert.deepEqual([...fromArray], TEST_ONLY_MNEMONIC_WORDS);
  assert.ok(Object.isFrozen(fromString), 'parsed mnemonic should be frozen');

  // Extra whitespace/newlines, surrounding whitespace and uppercase words normalize away.
  const messy = `  ${TEST_ONLY_MNEMONIC_WORDS.map((word, index) => (index % 2 === 0 ? word.toUpperCase() : word)).join(' \n\t ')}  `;
  assert.deepEqual([...parseMnemonic(messy)], TEST_ONLY_MNEMONIC_WORDS);
  assert.deepEqual([...parseMnemonic(TEST_ONLY_MNEMONIC_WORDS.map(word => ` ${word} `))], TEST_ONLY_MNEMONIC_WORDS);

  // Shape-only validation in parseMnemonic: 24 non-empty words pass even if they are not a valid
  // TON mnemonic; checksum/wordlist validation happens in deriveWallet (tested below).
  assert.equal(parseMnemonic(ONE_WORD_SENTINELS).length, 24);
});

test('parseMnemonic rejects wrong word counts and empty/non-string input without echoing words', () => {
  const sentinel23 = ONE_WORD_SENTINELS.slice(0, 23);
  const sentinel25 = [...ONE_WORD_SENTINELS, `${SENTINEL_WORD}extra`];

  const cases = [
    ['missing (undefined)', undefined],
    ['missing (null)', null],
    ['empty string', ''],
    ['whitespace-only string', '   \n\t '],
    ['non-string/non-array number', 42],
    ['non-string/non-array object', { words: ONE_WORD_SENTINELS }],
    ['23-word string', sentinel23.join(' ')],
    ['25-word string', sentinel25.join(' ')],
    ['23-word array', sentinel23],
    ['25-word array', sentinel25],
    ['empty array', []],
    ['array with empty word', [...ONE_WORD_SENTINELS.slice(0, 23), '   ']],
    ['array with non-string word', [...ONE_WORD_SENTINELS.slice(0, 23), 7]],
  ];

  for (const [label, input] of cases) {
    assert.throws(
      () => parseMnemonic(input),
      (error) => {
        assert.equal(isSignerError('INVALID_MNEMONIC')(error), true, label);
        const text = `${error.message}\n${error.stack ?? ''}`;
        for (const sentinel of [...ONE_WORD_SENTINELS, `${SENTINEL_WORD}extra`]) {
          assert.equal(text.includes(sentinel), false, `${label}: error must not echo input words`);
        }
        return true;
      },
      label,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Wallet derivation
// ---------------------------------------------------------------------------

test('deriveWallet v4r2 is deterministic and returns valid mainnet address, init and key material', async () => {
  const first = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC, version: 'v4r2' });
  const second = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC_WORDS, version: 'v4r2' });
  const defaulted = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC }); // version defaults to v4r2
  const third = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC_WORDS, version: 'v4r2', workchain: 0 });

  for (const candidate of [first, second, defaulted, third]) {
    assert.equal(candidate.version, 'v4r2');
    assert.equal(candidate.workchain, 0);
    assert.equal(candidate.raw, first.raw);
    assert.equal(candidate.address, first.address);
    assert.ok(candidate.publicKey.equals(first.publicKey));
    assert.ok(candidate.secretKey.equals(first.secretKey));
    assert.deepEqual(candidate.init, first.init);
    assert.equal(candidate.walletId, EXPECTED_V4R2_WALLET_ID);
    assert.deepEqual(candidate.contractRef, first.contractRef);
  }

  // Raw address: "0:" + 32-byte hash; friendly: mainnet, bounceable, URL-safe base64 (48 chars, EQ...).
  assert.match(first.raw, /^0:[0-9a-f]{64}$/);
  const parsedRaw = Address.parse(first.raw);
  assert.equal(parsedRaw.workChain, 0);
  assert.equal(parsedRaw.hash.toString('hex'), first.raw.slice(2));
  assert.match(first.address, /^EQ[0-9A-Za-z_-]{46}$/);
  assert.equal(first.address, parsedRaw.toString({ urlSafe: true, bounceable: true, testOnly: false }));
  assert.equal(Address.parse(first.address).toRawString(), first.raw);
  assert.equal(addressEquals(first.address, first.raw), true);
  assert.equal(addressEquals(first.raw, first.address), true);
  assert.equal(toRawAddress(first.address), first.raw);
  assert.equal(toRawAddress(first.raw), first.raw);

  // Non-bounceable, URL-safe encoding of the same address must compare equal via the helpers.
  const nonBounceable = parsedRaw.toString({ urlSafe: true, bounceable: false, testOnly: false });
  assert.notEqual(nonBounceable, first.address);
  assert.equal(addressEquals(first.address, nonBounceable), true);
  assert.equal(toRawAddress(nonBounceable), first.raw);
  assert.equal(addressEquals(first.address, OTHER_WALLET.address), false);
  assert.equal(addressEquals('not-an-address', first.raw), false);
  assert.equal(addressEquals(first.raw, null), false);
  assert.throws(() => toRawAddress('not-an-address'), isSignerError('INVALID_ADDRESS'));

  // Key material: Ed25519 public key (32 bytes) + secret key (64 bytes, seed || public key).
  assert.equal(first.publicKey.length, 32);
  assert.equal(first.secretKey.length, 64);
  assert.ok(first.secretKey.subarray(32).equals(first.publicKey));
  assert.notDeepEqual(first.publicKey, OTHER_WALLET.publicKey);

  // v4r2 init: code/data BOC cells re-create the wallet address; data = seqno(32) | walletId(32) | publicKey(256) | plugins(1).
  const codeCell = Cell.fromBase64(first.init.codeBoc64);
  const dataCell = Cell.fromBase64(first.init.dataBoc64);
  assert.equal(contractAddress(0, { code: codeCell, data: dataCell }).toRawString(), first.raw);
  const dataSlice = dataCell.beginParse();
  assert.equal(dataSlice.loadUint(32), 0);
  assert.equal(dataSlice.loadUint(32), EXPECTED_V4R2_WALLET_ID);
  assert.ok(dataSlice.loadBuffer(32).equals(first.publicKey));
  assert.equal(dataSlice.loadBit(), false);
  assert.equal(first.contractRef.kind, 'WalletContractV4');
  assert.deepEqual(first.contractRef, {
    kind: 'WalletContractV4',
    version: 'v4r2',
    workchain: 0,
    walletId: EXPECTED_V4R2_WALLET_ID,
    address: first.raw,
    addressFriendly: first.address,
  });
  assert.equal(first.contractRef.address, first.raw);

  // A different mnemonic must not derive the same wallet.
  assert.notEqual(first.raw, OTHER_WALLET.raw);
});

test('deriveWallet supports v4r2, v5r1 and v3r2 with distinct addresses and mainnet wallet ids', async () => {
  const raws = new Set();
  for (const version of SUPPORTED_WALLET_VERSIONS) {
    const wallet = WALLETS[version];
    const expected = EXPECTED_MODES[version];
    assert.equal(wallet.version, version);
    assert.equal(wallet.workchain, 0);
    assert.match(wallet.raw, /^0:[0-9a-f]{64}$/, `${version} raw address`);
    assert.ok(Address.parse(wallet.address).equals(Address.parse(wallet.raw)), `${version} friendly/raw consistency`);
    assert.equal(toRawAddress(wallet.address), wallet.raw);
    assert.equal(wallet.contractRef.kind, expected.kind);
    assert.equal(wallet.contractRef.address, wallet.raw);
    assert.notEqual(wallet.address, OTHER_WALLET.address);
    raws.add(wallet.raw);
  }
  assert.equal(raws.size, 3, 'v4r2, v5r1 and v3r2 must derive distinct addresses for the same mnemonic');

  // Same mnemonic => same key pair regardless of wallet contract version.
  assert.ok(walletV5R1.publicKey.equals(walletV4R2.publicKey));
  assert.ok(walletV3R2.publicKey.equals(walletV4R2.publicKey));
  assert.ok(walletV5R1.secretKey.equals(walletV4R2.secretKey));

  // v4r2 / v3r2: default wallet id 698983191 + workchain.
  assert.equal(walletV4R2.walletId, EXPECTED_V4R2_WALLET_ID);
  assert.equal(walletV3R2.walletId, EXPECTED_V4R2_WALLET_ID);
  assert.equal(walletV4R2.walletId, 698983191);
  assert.equal(walletV3R2.walletId, 698983191);

  // v5r1: mainnet networkGlobalId -239 with explicit client context.
  assert.deepEqual(walletV5R1.walletId, {
    networkGlobalId: -239,
    context: { walletVersion: 'v5r1', workchain: 0, subwalletNumber: 0 },
  });
  assert.equal(EXPECTED_V5R1_MAINNET_WALLET_ID, 2147483409);
  const v5Data = Cell.fromBase64(walletV5R1.init.dataBoc64).beginParse();
  assert.equal(v5Data.loadUint(1), 1, 'is_signature_allowed');
  assert.equal(v5Data.loadUint(32), 0, 'seqno');
  assert.equal(v5Data.loadInt(32), EXPECTED_V5R1_MAINNET_WALLET_ID, 'serialized mainnet v5r1 wallet id');
  assert.ok(v5Data.loadBuffer(32).equals(walletV5R1.publicKey));
  assert.equal(v5Data.loadBit(), false);
  assert.equal(walletV5R1.contractRef.kind, 'WalletContractV5R1');

  // Cross-check with @ton/ton's own defaults: mainnet v4r2 / v5r1 / v3r2 addresses must match.
  assert.equal(
    WalletContractV4.create({ publicKey: walletV4R2.publicKey, workchain: 0 }).address.toRawString(),
    walletV4R2.raw,
  );
  assert.equal(
    WalletContractV5R1.create({ publicKey: walletV5R1.publicKey, workchain: 0 }).address.toRawString(),
    walletV5R1.raw,
  );
  assert.equal(
    WalletContractV5R1.create({ publicKey: walletV5R1.publicKey, workchain: 0 }).walletId.networkGlobalId,
    -239,
  );
  assert.equal(
    WalletContractV3R2.create({ publicKey: walletV3R2.publicKey, workchain: 0 }).address.toRawString(),
    walletV3R2.raw,
  );

  // v3r2 init layout: seqno(32) | walletId(32) | publicKey(256).
  const v3Data = Cell.fromBase64(walletV3R2.init.dataBoc64).beginParse();
  assert.equal(v3Data.loadUint(32), 0);
  assert.equal(v3Data.loadUint(32), EXPECTED_V4R2_WALLET_ID);
  assert.ok(v3Data.loadBuffer(32).equals(walletV3R2.publicKey));
  assert.equal(
    contractAddress(0, { code: Cell.fromBase64(walletV3R2.init.codeBoc64), data: Cell.fromBase64(walletV3R2.init.dataBoc64) }).toRawString(),
    walletV3R2.raw,
  );

  // Masterchain (workchain -1): v5r1 wallet id context must follow the requested workchain rather
  // than @ton/ton's hardcoded workchain-0 default context.
  const masterchainV5 = await deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC_WORDS, version: 'v5r1', workchain: -1 });
  assert.match(masterchainV5.raw, /^-1:[0-9a-f]{64}$/);
  assert.equal(masterchainV5.contractRef.workchain, -1);
  assert.deepEqual(masterchainV5.walletId, {
    networkGlobalId: -239,
    context: { walletVersion: 'v5r1', workchain: -1, subwalletNumber: 0 },
  });
  assert.equal(
    WalletContractV5R1.create({
      publicKey: masterchainV5.publicKey,
      workchain: -1,
      walletId: masterchainV5.walletId,
    }).address.toRawString(),
    masterchainV5.raw,
  );
  assert.notEqual(masterchainV5.raw, walletV5R1.raw);
});

// ---------------------------------------------------------------------------
// 3. Signed external-in construction
// ---------------------------------------------------------------------------

test('buildSignedExternalTransfer builds signed external-in messages for v4r2, v5r1 and v3r2 (deployed and undeployed)', () => {
  for (const version of SUPPORTED_WALLET_VERSIONS) {
    const wallet = WALLETS[version];
    const expected = EXPECTED_MODES[version];
    for (const deployed of [false, true]) {
      // Cover both raw and friendly recipient inputs; v5r1 uses the friendly form.
      const to = version === 'v5r1' ? OTHER_WALLET.address : RECIPIENT_RAW;
      const expectedToRaw = Address.parse(to).toRawString();
      const bounce = version === 'v3r2';
      const built = buildTransfer(wallet, { to, deployed, bounce, seqno: 5 });

      // Return shape.
      assert.equal(typeof built.bocBase64, 'string');
      assert.ok(built.bocBase64.length > 0);
      assert.match(built.transferHashHex, /^[0-9a-f]{64}$/);
      assert.match(built.externalMessageHashHex, /^[0-9a-f]{64}$/);
      assert.match(built.bodyHashHex, /^[0-9a-f]{64}$/);
      assert.equal(built.innerBodyHashHex, built.bodyHashHex);
      assert.equal(built.walletAddressRaw, wallet.raw);
      assert.equal(built.walletAddressFriendly, wallet.address);
      assert.equal(built.destinationRaw, expectedToRaw);
      assert.equal(
        built.destinationFriendly,
        Address.parse(expectedToRaw).toString({ urlSafe: true, bounceable: true, testOnly: false }),
      );
      assert.equal(built.valueNano, BigInt(PAYMENT_VALUE).toString());
      assert.equal(built.seqno, 5);
      assert.equal(built.timeout, PAYMENT_TIMEOUT);
      assert.equal(built.bounce, bounce);
      assert.equal(built.deployed, deployed);
      assert.equal(built.hasInit, !deployed);
      assert.equal(built.sendMode, expected.sendMode);
      assert.equal(built.version, version);
      assert.equal(built.signatureLayout, expected.layout);
      assert.equal(built.bodyHashHex, BODY_CELL.hash().toString('hex'));
      assert.equal(built.innerBodyHashHex, BODY_CELL.hash().toString('hex'));
      assert.ok(Cell.fromBase64(built.innerBodyBoc64).equals(BODY_CELL));

      // Returned BOC is one external-in message addressed to the wallet, with init iff undeployed.
      const { root, message } = parseExternalMessage(built.bocBase64);
      assert.equal(message.info.type, 'external-in');
      assert.ok(message.info.dest.equals(Address.parse(wallet.raw)));
      assert.equal(message.info.dest.toRawString(), wallet.raw);
      assert.equal(message.init !== null, !deployed, `${version} deployed=${deployed}: init presence`);
      if (deployed) {
        assert.equal(message.init, null);
      } else {
        assert.equal(contractAddress(message.info.dest.workChain, message.init).toRawString(), wallet.raw);
        assert.ok(message.init.code.equals(Cell.fromBase64(wallet.init.codeBoc64)));
        assert.ok(message.init.data.equals(Cell.fromBase64(wallet.init.dataBoc64)));
      }
      assert.ok(message.body.equals(Cell.fromBase64(built.bodyBoc64)), 'bodyBoc64 must equal the external message body');
      assert.equal(message.body.hash().toString('hex'), built.transferHashHex);
      assert.equal(root.hash().toString('hex'), built.externalMessageHashHex);

      // Test-side parse of the signed transfer: signature, wallet id, seqno, timeout, send mode,
      // recipient, value, bounce flag and inner body cell must all match the inputs.
      const transfer = readSignedTransfer(wallet, message.body);
      assert.equal(transfer.walletId, expected.walletId);
      assert.equal(transfer.timeout, PAYMENT_TIMEOUT);
      assert.equal(transfer.seqno, 5);
      assert.equal(transfer.actionMode, expected.sendMode);
      assert.equal(transfer.outMsg.info.type, 'internal');
      assert.equal(transfer.outMsg.info.dest.toRawString(), expectedToRaw);
      assert.equal(transfer.outMsg.info.value.coins, BigInt(PAYMENT_VALUE));
      assert.equal(transfer.outMsg.info.bounce, bounce);
      assert.ok(transfer.outMsg.body.equals(BODY_CELL));

      // Library verifier with publicKey (Buffer and hex forms, raw and friendly wallet address).
      const verified = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: wallet.raw,
        publicKey: wallet.publicKey,
      });
      assert.equal(verified.ok, true, JSON.stringify(verified.errors));
      assert.equal(verified.messageType, 'external-in');
      assert.equal(verified.signatureValid, true);
      assert.equal(verified.signatureChecked, true);
      assert.equal(verified.signatureLayout, expected.layout);
      assert.equal(verified.destination, wallet.raw);
      assert.equal(verified.destinationFriendly, wallet.address);
      assert.equal(verified.hasInit, !deployed);
      assert.equal(verified.initMatchesAddress, deployed ? null : true);
      assert.equal(verified.value, null, 'external-in messages carry no value');
      assert.equal(verified.bodyHash, built.transferHashHex);
      assert.equal(verified.transferHashHex, built.transferHashHex);
      assert.equal(verified.externalMessageHashHex, built.externalMessageHashHex);
      assert.equal(verified.walletId, expected.walletId);
      assert.equal(verified.seqno, 5);
      assert.equal(verified.timeout, PAYMENT_TIMEOUT);
      assert.deepEqual(verified.errors, []);

      const verifiedHexKey = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: wallet.address,
        publicKey: wallet.publicKey.toString('hex'),
      });
      assert.equal(verifiedHexKey.ok, true);
      assert.equal(verifiedHexKey.signatureValid, true);

      // Without publicKey: structure and destination are checked; signature is not.
      const structural = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: wallet.raw,
      });
      assert.equal(structural.ok, true);
      assert.equal(structural.signatureValid, null);
      assert.equal(structural.signatureChecked, false);
      assert.equal(structural.signatureLayout, expected.layout);
      assert.equal(structural.bodyHash, built.transferHashHex);
      assert.equal(structural.seqno, 5);
      assert.equal(structural.walletId, expected.walletId);

      // A wrong layout hint must not cause a false negative: the verifier falls back to the other layout.
      const wrongHint = version === 'v5r1' ? 'v4r2' : 'v5r1';
      const hinted = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: wallet.raw,
        publicKey: wallet.publicKey,
        walletVersion: wrongHint,
      });
      assert.equal(hinted.ok, true);
      assert.equal(hinted.signatureValid, true);
      assert.equal(hinted.signatureLayout, expected.layout);
    }
  }
});

test('buildSignedExternalTransfer signs target body cells that carry refs (jetton-style payloads)', () => {
  // Real step bodies (e.g. jetton transfers with a forward payload) are cells with refs, not
  // just flat bits. The signed body hash and the refs must survive the entire pipeline.
  const bodyWithRefs = beginCell()
    .storeUint(0x0f8a7ea5, 32)
    .storeRef(beginCell().storeStringTail('forward payload in ref').endCell())
    .storeRef(beginCell().storeUint(7, 8).endCell())
    .endCell();
  const bodyWithRefsBoc64 = bodyWithRefs.toBoc().toString('base64');
  assert.ok(bodyWithRefs.refs.length === 2);

  for (const version of SUPPORTED_WALLET_VERSIONS) {
    const wallet = WALLETS[version];
    const built = buildTransfer(wallet, {
      to: OTHER_WALLET.address,
      deployed: false,
      seqno: 0,
      bodyBoc64: bodyWithRefsBoc64,
    });
    assert.equal(built.bodyHashHex, bodyWithRefs.hash().toString('hex'));
    assert.equal(built.innerBodyHashHex, bodyWithRefs.hash().toString('hex'));
    assert.ok(Cell.fromBase64(built.innerBodyBoc64).equals(bodyWithRefs));

    const { message } = parseExternalMessage(built.bocBase64);
    const transfer = readSignedTransfer(wallet, message.body);
    assert.ok(transfer.outMsg.body.equals(bodyWithRefs), `${version}: inner message body refs must be preserved`);

    const verified = verifySignedExternalTransfer({
      bocBase64: built.bocBase64,
      walletAddressRaw: wallet.raw,
      publicKey: wallet.publicKey,
    });
    assert.equal(verified.ok, true, `${version}: ${JSON.stringify(verified.errors)}`);
    assert.equal(verified.signatureValid, true);
    assert.equal(verified.bodyHash, built.transferHashHex);
  }
});

test('buildSignedExternalTransfer is deterministic and binds seqno, body, timeout, recipient and value', () => {
  for (const version of ['v4r2', 'v5r1']) {
    const wallet = WALLETS[version];
    const base = buildTransfer(wallet, { seqno: 0, deployed: true });

    // Same inputs => byte-identical external message and identical hashes.
    const again = buildTransfer(wallet, { seqno: 0, deployed: true });
    assert.deepEqual(again, base, `${version}: repeated build must be deterministic`);
    assert.equal(again.bocBase64, base.bocBase64);

    // init presence changes only the external message (init is outside the signed transfer body),
    // so transferHashHex stays the same while externalMessageHashHex/bocBase64 change.
    const undeployed = buildTransfer(wallet, { seqno: 0, deployed: false });
    assert.equal(undeployed.transferHashHex, base.transferHashHex);
    assert.equal(undeployed.bodyBoc64, base.bodyBoc64);
    assert.notEqual(undeployed.externalMessageHashHex, base.externalMessageHashHex);
    assert.notEqual(undeployed.bocBase64, base.bocBase64);
    assert.equal(undeployed.hasInit, true);
    assert.equal(base.hasInit, false);

    // seqno 0 + deployed=false: external message carries init and verifies; deployed=true carries none.
    const undeployedParsed = parseExternalMessage(undeployed.bocBase64);
    assert.notEqual(undeployedParsed.message.init, null, `${version}: undeployed wallet must embed init`);
    assert.equal(undeployedParsed.message.info.type, 'external-in');
    assert.equal(undeployedParsed.message.info.dest.toRawString(), wallet.raw);
    assert.equal(contractAddress(undeployedParsed.message.info.dest.workChain, undeployedParsed.message.init).toRawString(), wallet.raw);
    const undeployedVerified = verifySignedExternalTransfer({
      bocBase64: undeployed.bocBase64,
      walletAddressRaw: wallet.raw,
      publicKey: wallet.publicKey,
    });
    assert.equal(undeployedVerified.ok, true, `${version}: seqno 0 undeployed message must verify`);
    assert.equal(undeployedVerified.hasInit, true);
    assert.equal(undeployedVerified.initMatchesAddress, true);
    assert.equal(undeployedVerified.seqno, 0);
    assert.equal(undeployedVerified.signatureValid, true);
    const deployedParsed = parseExternalMessage(base.bocBase64);
    assert.equal(deployedParsed.message.init, null, `${version}: deployed wallet must not embed init`);

    // Changing any signed input changes the signed transfer hash and the external message hash.
    const variants = {
      seqno: buildTransfer(wallet, { seqno: 1, deployed: true }),
      body: buildTransfer(wallet, { bodyBoc64: BODY_ALT_BOC64, deployed: true }),
      timeout: buildTransfer(wallet, { timeout: PAYMENT_TIMEOUT - 1, deployed: true }),
      recipient: buildTransfer(wallet, { to: RECIPIENT_OTHER_RAW, deployed: true }),
      value: buildTransfer(wallet, { valueNano: '1500000001', deployed: true }),
    };
    for (const [label, variant] of Object.entries(variants)) {
      assert.notEqual(variant.transferHashHex, base.transferHashHex, `${version}: ${label} must change transferHashHex`);
      assert.notEqual(variant.externalMessageHashHex, base.externalMessageHashHex, `${version}: ${label} must change externalMessageHashHex`);
      assert.notEqual(variant.bocBase64, base.bocBase64, `${version}: ${label} must change bocBase64`);
      const verified = verifySignedExternalTransfer({
        bocBase64: variant.bocBase64,
        walletAddressRaw: wallet.raw,
        publicKey: wallet.publicKey,
      });
      assert.equal(verified.ok, true, `${version}: ${label} variant must verify`);
      assert.equal(verified.signatureValid, true);
      assert.equal(verified.bodyHash, variant.transferHashHex);
    }

    const seqnoVariant = variants.seqno;
    assert.equal(verifySignedExternalTransfer({ bocBase64: seqnoVariant.bocBase64, walletAddressRaw: wallet.raw, publicKey: wallet.publicKey }).seqno, 1);
    const bodyVariant = variants.body;
    assert.equal(bodyVariant.bodyHashHex, BODY_CELL_ALT.hash().toString('hex'));
    assert.equal(bodyVariant.innerBodyHashHex, BODY_CELL_ALT.hash().toString('hex'));
    assert.equal(verifySignedExternalTransfer({ bocBase64: bodyVariant.bocBase64, walletAddressRaw: wallet.raw, publicKey: wallet.publicKey }).bodyHash, bodyVariant.transferHashHex);
    const timeoutVariant = variants.timeout;
    assert.equal(verifySignedExternalTransfer({ bocBase64: timeoutVariant.bocBase64, walletAddressRaw: wallet.raw, publicKey: wallet.publicKey }).timeout, PAYMENT_TIMEOUT - 1);
    const recipientVariant = variants.recipient;
    assert.equal(verifySignedExternalTransfer({ bocBase64: recipientVariant.bocBase64, walletAddressRaw: wallet.raw, publicKey: wallet.publicKey }).destination, wallet.raw);
    const valueVariant = variants.value;
    assert.equal(valueVariant.valueNano, '1500000001');

    // Default timeout is now + 3600 seconds.
    const before = Math.floor(Date.now() / 1000);
    const defaultTimeout = buildTransfer(wallet, { deployed: true, timeout: undefined }).timeout;
    const after = Math.floor(Date.now() / 1000);
    assert.ok(defaultTimeout >= before + 3600 && defaultTimeout <= after + 3600, `${version}: default timeout window`);
  }
});

// ---------------------------------------------------------------------------
// 4. Verification, authentication and tamper detection
// ---------------------------------------------------------------------------

test('verifySignedExternalTransfer authenticates the signature and detects tampered destination/body', () => {
  for (const version of SUPPORTED_WALLET_VERSIONS) {
    const wallet = WALLETS[version];
    const expected = EXPECTED_MODES[version];
    for (const deployed of [false, true]) {
      const built = buildTransfer(wallet, { deployed, seqno: 2, to: OTHER_WALLET.address });
      const tag = `${version} deployed=${deployed}`;

      // Sanity: untouched message verifies.
      const good = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: wallet.raw,
        publicKey: wallet.publicKey,
      });
      assert.equal(good.ok, true, `${tag}: ${JSON.stringify(good.errors)}`);
      assert.equal(good.signatureValid, true);
      assert.equal(good.signatureLayout, expected.layout);

      // Wrong public key (a different mnemonic's key): signature must fail, and parsed signed
      // fields must not be reported as trustworthy.
      const wrongKey = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: wallet.raw,
        publicKey: OTHER_WALLET.publicKey,
      });
      assert.equal(wrongKey.ok, false, `${tag}: wrong public key`);
      assert.equal(wrongKey.signatureValid, false);
      assert.equal(wrongKey.signatureChecked, true);
      assert.equal(wrongKey.signatureLayout, expected.layout);
      assert.ok(wrongKey.errors.includes('invalid_signature'));
      assert.equal(wrongKey.bodyHash, built.transferHashHex);
      assert.equal(wrongKey.destination, wallet.raw);
      assert.equal(wrongKey.seqno, null);
      assert.equal(wrongKey.walletId, null);
      assert.equal(wrongKey.timeout, null);

      // Wrong expected wallet address: destination mismatch even though the body signature is valid.
      const wrongWallet = verifySignedExternalTransfer({
        bocBase64: built.bocBase64,
        walletAddressRaw: OTHER_WALLET.raw,
        publicKey: wallet.publicKey,
      });
      assert.equal(wrongWallet.ok, false, `${tag}: wrong expected wallet`);
      assert.equal(wrongWallet.signatureValid, true, 'body signature is independent of the external destination');
      assert.equal(wrongWallet.destination, wallet.raw, 'destination is the actual external-in destination');
      assert.ok(wrongWallet.errors.includes('destination_mismatch'));

      // Tampered destination: rebuild the external-in message with another destination.
      const tamperedDestinationBoc = rebuildExternalMessage(built.bocBase64, message => ({
        ...message,
        info: { ...message.info, dest: Address.parse(OTHER_WALLET.raw) },
      }));
      const destinationTamper = verifySignedExternalTransfer({
        bocBase64: tamperedDestinationBoc,
        walletAddressRaw: wallet.raw,
        publicKey: wallet.publicKey,
      });
      assert.equal(destinationTamper.ok, false, `${tag}: tampered destination must not verify`);
      assert.equal(destinationTamper.destination, OTHER_WALLET.raw);
      assert.ok(destinationTamper.errors.includes('destination_mismatch'));
      assert.equal(destinationTamper.signatureValid, true, 'signature only covers the transfer body');
      if (deployed) {
        assert.equal(destinationTamper.initMatchesAddress, null);
        assert.equal(destinationTamper.errors.includes('init_address_mismatch'), false);
      } else {
        // The embedded init still hashes to the original wallet, not the tampered destination.
        assert.equal(destinationTamper.initMatchesAddress, false);
        assert.ok(destinationTamper.errors.includes('init_address_mismatch'));
      }

      // Tampered body: flip a bit inside the signed data region (seqno), leaving the message valid BOC.
      const signedDataBit = version === 'v5r1' ? 96 : 512 + 64;
      const tamperedBodyBoc = rebuildExternalMessage(built.bocBase64, message => ({
        ...message,
        body: flipBitInCell(message.body, signedDataBit),
      }));
      const bodyTamper = verifySignedExternalTransfer({
        bocBase64: tamperedBodyBoc,
        walletAddressRaw: wallet.raw,
        publicKey: wallet.publicKey,
      });
      assert.equal(bodyTamper.ok, false, `${tag}: tampered body must not verify`);
      assert.equal(bodyTamper.signatureValid, false);
      assert.equal(bodyTamper.signatureChecked, true);
      assert.equal(bodyTamper.signatureLayout, expected.layout);
      assert.ok(bodyTamper.errors.includes('invalid_signature'));
      assert.equal(bodyTamper.destination, wallet.raw);
      assert.notEqual(bodyTamper.bodyHash, built.transferHashHex);
      assert.equal(bodyTamper.seqno, null);
      assert.equal(bodyTamper.walletId, null);
      assert.equal(bodyTamper.timeout, null);

      // The same tampered body with a clean signature is not a valid wallet transfer.
      const { message: tamperedMessage } = parseExternalMessage(tamperedBodyBoc);
      const { dataCell: tamperedData, signature: tamperedSignature } = splitSignedBody(tamperedMessage.body, version);
      assert.equal(signVerify(tamperedData.hash(), tamperedSignature, wallet.publicKey), false);
    }
  }
});

test('verifySignedExternalTransfer without publicKey checks structure only and reports signatureValid=null', () => {
  const built = buildTransfer(walletV4R2, { deployed: false, seqno: 3 });
  const structural = verifySignedExternalTransfer({ bocBase64: built.bocBase64, walletAddressRaw: walletV4R2.raw });
  assert.equal(structural.ok, true);
  assert.equal(structural.signatureValid, null);
  assert.equal(structural.signatureChecked, false);
  assert.equal(structural.signatureLayout, 'front');
  assert.equal(structural.destination, walletV4R2.raw);
  assert.equal(structural.hasInit, true);
  assert.equal(structural.initMatchesAddress, true);
  assert.equal(structural.value, null);
  assert.equal(structural.bodyHash, built.transferHashHex);
  assert.equal(structural.seqno, 3);
  assert.equal(structural.timeout, PAYMENT_TIMEOUT);
  assert.equal(structural.walletId, EXPECTED_V4R2_WALLET_ID);
  assert.deepEqual(structural.errors, []);

  // Destination tampering is structural and is still detected without a public key.
  const tamperedDestinationBoc = rebuildExternalMessage(built.bocBase64, message => ({
    ...message,
    info: { ...message.info, dest: Address.parse(OTHER_WALLET.raw) },
  }));
  const destinationTamper = verifySignedExternalTransfer({
    bocBase64: tamperedDestinationBoc,
    walletAddressRaw: walletV4R2.raw,
  });
  assert.equal(destinationTamper.ok, false);
  assert.equal(destinationTamper.signatureValid, null);
  assert.ok(destinationTamper.errors.includes('destination_mismatch'));
  assert.equal(destinationTamper.initMatchesAddress, false);

  // Without a public key, a body bit-flip cannot be detected cryptographically: ok stays true and
  // signatureValid stays null. Callers that need authenticity MUST pass publicKey.
  const tamperedBodyBoc = rebuildExternalMessage(built.bocBase64, message => ({
    ...message,
    body: flipBitInCell(message.body, 512 + 64),
  }));
  const bodyTamperUnauthenticated = verifySignedExternalTransfer({
    bocBase64: tamperedBodyBoc,
    walletAddressRaw: walletV4R2.raw,
  });
  assert.equal(bodyTamperUnauthenticated.signatureChecked, false);
  assert.equal(bodyTamperUnauthenticated.signatureValid, null);
  assert.equal(bodyTamperUnauthenticated.ok, true, 'structure-only mode cannot authenticate the body');
  assert.notEqual(bodyTamperUnauthenticated.bodyHash, built.transferHashHex);
});

// ---------------------------------------------------------------------------
// 5. Input validation, non-external messages and secret-leak checks
// ---------------------------------------------------------------------------

test('deriving wallets rejects missing/invalid mnemonics, versions and workchains without leaking words', async () => {
  const cases = [
    ['no arguments', () => deriveWallet(), 'INVALID_MNEMONIC'],
    ['empty object', () => deriveWallet({}), 'INVALID_MNEMONIC'],
    ['null arguments', () => deriveWallet(null), 'INVALID_MNEMONIC'],
    ['empty mnemonic', () => deriveWallet({ mnemonic: '' }), 'INVALID_MNEMONIC'],
    ['23-word mnemonic', () => deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC_WORDS.slice(0, 23) }), 'INVALID_MNEMONIC'],
    ['24 non-TON words', () => deriveWallet({ mnemonic: ONE_WORD_SENTINELS }), 'INVALID_MNEMONIC'],
    ['unsupported version', () => deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC, version: 'v9' }), 'UNSUPPORTED_WALLET_VERSION'],
    ['unsupported workchain', () => deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC, workchain: 1 }), 'INVALID_WORKCHAIN'],
  ];

  for (const [label, run, expectedCode] of cases) {
    const error = await captureRejection(run);
    assert.equal(isSignerError(expectedCode)(error), true, label);
    assertNoMnemonicLeak(error);
    for (const sentinel of ONE_WORD_SENTINELS) {
      assert.equal(`${error.message}\n${error.stack ?? ''}`.includes(sentinel), false, `${label}: sentinel word leaked`);
    }
  }

  // The default version is still validated when explicitly wrong; a valid mnemonic must not be
  // echoed in the version error either.
  const versionError = await captureRejection(() => deriveWallet({ mnemonic: TEST_ONLY_MNEMONIC, version: 'v5r2' }));
  assert.equal(versionError.code, 'UNSUPPORTED_WALLET_VERSION');
  assertNoMnemonicLeak(versionError);

  // parseMnemonic does not validate the checksum: 24 non-empty dummy words parse, deriveWallet rejects.
  assert.equal(parseMnemonic(ONE_WORD_SENTINELS).length, 24);
  const checksumError = await captureRejection(() => deriveWallet({ mnemonic: ONE_WORD_SENTINELS }));
  assert.equal(checksumError.code, 'INVALID_MNEMONIC');
  for (const sentinel of ONE_WORD_SENTINELS) {
    assert.equal(`${checksumError.message}\n${checksumError.stack ?? ''}`.includes(sentinel), false, 'sentinel word leaked');
  }
});

test('buildSignedExternalTransfer rejects invalid addresses, amounts, flags, cells and keys without leaking secrets', () => {
  const base = {
    wallet: walletV4R2,
    secretKey: walletV4R2.secretKey,
    seqno: 0,
    deployed: false,
    to: RECIPIENT_RAW,
    valueNano: PAYMENT_VALUE,
    bodyBoc64: BODY_BOC64,
    timeout: PAYMENT_TIMEOUT,
  };
  const build = overrides => () => buildSignedExternalTransfer({ ...base, ...overrides });

  const cases = [
    ['missing wallet', { wallet: undefined }, 'INVALID_WALLET'],
    ['null wallet', { wallet: null }, 'INVALID_WALLET'],
    ['missing secretKey', { secretKey: undefined }, 'INVALID_KEY'],
    ['short secretKey', { secretKey: Buffer.alloc(10) }, 'INVALID_KEY'],
    ['non-numeric secretKey', { secretKey: 'not-a-key' }, 'INVALID_KEY'],
    ['secretKey from another wallet', { secretKey: OTHER_WALLET.secretKey }, 'KEY_MISMATCH'],
    ['invalid recipient', { to: 'not-a-ton-address' }, 'INVALID_ADDRESS'],
    ['empty recipient', { to: '' }, 'INVALID_ADDRESS'],
    ['recipient with whitespace', { to: `${RECIPIENT_RAW} ` }, 'INVALID_ADDRESS'],
    ['negative bigint value', { valueNano: -1n }, 'INVALID_VALUE'],
    ['negative number value', { valueNano: -1 }, 'INVALID_VALUE'],
    ['negative string value', { valueNano: '-1' }, 'INVALID_VALUE'],
    ['fractional string value', { valueNano: '1.5' }, 'INVALID_VALUE'],
    ['fractional number value', { valueNano: 1.5 }, 'INVALID_VALUE'],
    ['NaN value', { valueNano: NaN }, 'INVALID_VALUE'],
    ['empty string value', { valueNano: '' }, 'INVALID_VALUE'],
    ['non-numeric string value', { valueNano: '1e9' }, 'INVALID_VALUE'],
    ['missing value', { valueNano: undefined }, 'INVALID_VALUE'],
    ['value above coin limit', { valueNano: (1n << 120n).toString() }, 'INVALID_VALUE'],
    ['negative seqno', { seqno: -1 }, 'INVALID_SEQNO'],
    ['fractional seqno', { seqno: 2.5 }, 'INVALID_SEQNO'],
    ['string seqno', { seqno: '0' }, 'INVALID_SEQNO'],
    ['seqno out of uint32', { seqno: 2 ** 32 }, 'INVALID_SEQNO'],
    ['missing deployed flag', { deployed: undefined }, 'INVALID_DEPLOYED_FLAG'],
    ['non-boolean deployed flag', { deployed: 'false' }, 'INVALID_DEPLOYED_FLAG'],
    ['non-boolean bounce flag', { bounce: 'yes' }, 'INVALID_BOUNCE'],
    ['zero timeout', { timeout: 0 }, 'INVALID_TIMEOUT'],
    ['negative timeout', { timeout: -5 }, 'INVALID_TIMEOUT'],
    ['fractional timeout', { timeout: 1.5 }, 'INVALID_TIMEOUT'],
    ['timeout out of uint32', { timeout: 2 ** 32 }, 'INVALID_TIMEOUT'],
    ['non-base64 body', { bodyBoc64: '!!!!' }, 'INVALID_BASE64'],
    ['empty body', { bodyBoc64: '' }, 'INVALID_BASE64'],
    ['base64 that is not a BOC', { bodyBoc64: Buffer.from('hello').toString('base64') }, 'INVALID_BOC'],
    ['wallet address mismatch', { wallet: { ...walletV4R2, raw: RECIPIENT_OTHER_RAW, address: undefined } }, 'WALLET_MISMATCH'],
    ['wallet raw/friendly mismatch', { wallet: { ...walletV4R2, address: OTHER_WALLET.address } }, 'INVALID_WALLET'],
    ['wallet init tampered', { wallet: { ...walletV4R2, init: { ...walletV4R2.init, dataBoc64: OTHER_WALLET.init.dataBoc64 } } }, 'WALLET_MISMATCH'],
    ['wallet init missing code', { wallet: { ...walletV4R2, init: { ...walletV4R2.init, codeBoc64: undefined } } }, 'INVALID_BASE64'],
    ['v4r2 walletId wrong type', { wallet: { ...walletV4R2, walletId: { networkGlobalId: -239 } } }, 'INVALID_WALLET'],
  ];

  for (const [label, overrides, expectedCode] of cases) {
    assert.throws(build(overrides), (error) => {
      assert.equal(isSignerError(expectedCode)(error), true, label);
      assertNoSecretKeyLeak(error, walletV4R2.secretKey);
      assertNoSecretKeyLeak(error, OTHER_WALLET.secretKey);
      assertNoMnemonicLeak(error);
      return true;
    }, label);
  }

  // v5r1 is mainnet-pinned: a non-mainnet walletId networkGlobalId must be rejected.
  assert.throws(
    () => buildTransfer(walletV5R1, {
      wallet: {
        ...walletV5R1,
        walletId: {
          networkGlobalId: -3,
          context: { walletVersion: 'v5r1', workchain: 0, subwalletNumber: 0 },
        },
      },
    }),
    isSignerError('UNSUPPORTED_NETWORK'),
  );

  // Successful build output must not contain mnemonic words or secret key material.
  const built = buildTransfer(walletV4R2, { deployed: false });
  const serialized = JSON.stringify(built);
  const secretHex = walletV4R2.secretKey.toString('hex');
  const secretBase64 = walletV4R2.secretKey.toString('base64');
  assert.equal(serialized.includes(TEST_ONLY_MNEMONIC), false);
  assert.equal(serialized.includes(secretHex), false);
  assert.equal(serialized.includes(secretHex.slice(0, 24)), false);
  assert.equal(serialized.includes(secretBase64), false);
  for (let index = 0; index + 2 < TEST_ONLY_MNEMONIC_WORDS.length; index += 1) {
    assert.equal(serialized.includes(TEST_ONLY_MNEMONIC_WORDS.slice(index, index + 3).join(' ')), false);
  }
});

test('verifySignedExternalTransfer rejects malformed inputs and non-external-in messages', () => {
  const built = buildTransfer(walletV4R2, { deployed: false });
  const minted = { bocBase64: built.bocBase64, walletAddressRaw: walletV4R2.raw };

  const invalidCases = [
    ['no arguments', () => verifySignedExternalTransfer(), 'INVALID_BASE64'],
    ['invalid base64', () => verifySignedExternalTransfer({ ...minted, bocBase64: '!!!!' }), 'INVALID_BASE64'],
    ['empty BOC', () => verifySignedExternalTransfer({ ...minted, bocBase64: '' }), 'INVALID_BASE64'],
    ['base64 but not a BOC', () => verifySignedExternalTransfer({ ...minted, bocBase64: Buffer.from('hello').toString('base64') }), 'INVALID_BOC'],
    ['BOC with non-message cell', () => verifySignedExternalTransfer({ ...minted, bocBase64: beginCell().endCell().toBoc().toString('base64') }), 'INVALID_MESSAGE'],
    ['missing wallet address', () => verifySignedExternalTransfer({ bocBase64: built.bocBase64 }), 'INVALID_ADDRESS'],
    ['invalid wallet address', () => verifySignedExternalTransfer({ ...minted, walletAddressRaw: 'not-an-address' }), 'INVALID_ADDRESS'],
    ['invalid public key hex', () => verifySignedExternalTransfer({ ...minted, publicKey: 'zz' }), 'INVALID_KEY'],
    ['short public key buffer', () => verifySignedExternalTransfer({ ...minted, publicKey: Buffer.alloc(31) }), 'INVALID_KEY'],
    ['invalid layout hint', () => verifySignedExternalTransfer({ ...minted, signatureLayout: 'middle' }), 'INVALID_LAYOUT'],
    ['invalid wallet version hint', () => verifySignedExternalTransfer({ ...minted, walletVersion: 'v9' }), 'UNSUPPORTED_WALLET_VERSION'],
  ];
  for (const [label, run, expectedCode] of invalidCases) {
    assert.throws(run, isSignerError(expectedCode), label);
  }

  // A structurally valid internal message is not an external-in message: ok=false, not a throw.
  const internalMessage = {
    info: {
      type: 'internal',
      ihrDisabled: true,
      bounce: false,
      bounced: false,
      src: Address.parse(walletV4R2.raw),
      dest: Address.parse(RECIPIENT_OTHER_RAW),
      value: { coins: 123456789n },
      ihrFee: 0n,
      forwardFee: 0n,
      createdLt: 0n,
      createdAt: 0,
    },
    init: null,
    body: beginCell().storeUint(0, 32).endCell(),
  };
  const internalBoc = beginCell().store(storeMessage(internalMessage)).endCell().toBoc().toString('base64');
  const internalResult = verifySignedExternalTransfer({
    bocBase64: internalBoc,
    walletAddressRaw: walletV4R2.raw,
    publicKey: walletV4R2.publicKey,
  });
  assert.equal(internalResult.ok, false);
  assert.equal(internalResult.messageType, 'internal');
  assert.equal(internalResult.destination, RECIPIENT_OTHER_RAW);
  assert.equal(internalResult.value, '123456789');
  assert.equal(internalResult.hasInit, false);
  assert.equal(internalResult.signatureValid, null);
  assert.equal(internalResult.signatureChecked, false);
  assert.equal(internalResult.signatureLayout, null);
  assert.ok(internalResult.errors.includes('not_external_in'));
  assert.equal(internalResult.bodyHash, internalMessage.body.hash().toString('hex'));
});
