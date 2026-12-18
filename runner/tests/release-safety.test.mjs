import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlist, applyInstall, checkRunner } from '../a9-runner.mjs';
import { readRunnerEnv } from '../launch-env.mjs';

test('startup uses explicit argument vectors, dry by default, live only on specific installation', () => {
  const dry = buildPlist({ envFile: '/tmp/a & b' });
  assert.match(dry, /--runner-env/);
  assert.match(dry, /a &amp; b/);
  assert.doesNotMatch(dry, /--execute|\/bin\/zsh|source /);
  const live = buildPlist({ live: true });
  assert.match(live, /<string>--execute<\/string>/);
  assert.doesNotMatch(live, /OPS_|TOKEN|KEY/);
});

test('temporary plist install does not start a service or execute the environment file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-runner-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, 'config.env'), plistPath = join(dir, 'test.plist'), logDir = join(dir, 'logs');
  const env = [
    'A9_NETWORK=mainnet', 'A9_PROTOCOL_VERSION=v17.5', 'A9_DAEMON_HEALTH_PORT=9001',
    'TONCENTER_API_BASE=https://offline.invalid/api/v2', 'A9_JETTON_MASTER_ADDRESS=0:' + 'a'.repeat(64),
    'A9_PRESALE_HOT_WALLET_ADDRESS=0:' + 'b'.repeat(64), 'A9_PRESALE_HOT_WALLET_NAME=isolated',
    'CLOUDFLARE_ACCOUNT_ID=mock', 'CLOUDFLARE_D1_DATABASE_ID=mock', 'CLOUDFLARE_API_TOKEN=mock',
    'ACTON_WALLETS_FILE=',
  ].join('\n');
  await writeFile(envFile, env, { mode: 0o600 });
  assert.equal((await readRunnerEnv(envFile)).ACTON_WALLETS_FILE, undefined);
  const options = { envFile, plistPath, logDir, exec: () => assert.fail('no system calls in dry mode') };
  const done = await applyInstall(options);
  assert.equal(done.started, false);
  assert.equal(done.live, false);
  assert.equal(await readFile(plistPath, 'utf8'), buildPlist({ envFile, logDir }));
  await assert.rejects(applyInstall(options), /EEXIST/);
  await assert.rejects(checkRunner({ ...options, live: true }), /execution confirmations/);
  await writeFile(envFile, env + '\nOPS_EXECUTE=1\nOPS_CONFIRM=YES\nOPS_CONFIRM_MAINNET=YES');
  const offline = (command, args, opts) => {
    assert.equal(command, 'acton');
    assert.deepEqual(args, ['--version']);
    assert.ok(opts.env.PATH.includes('/.acton/bin'));
    assert.equal(opts.env.CLOUDFLARE_API_TOKEN, undefined);
    return { status: 0, stdout: 'acton 1.1.0 (mock)' };
  };
  const checked = await checkRunner({ ...options, live: true, exec: offline });
  assert.deepEqual(checked, { ok: true, live: true, network: 'mainnet', healthPort: 9001, protocolVersion: 'v17.5' });
  await assert.rejects(checkRunner({ ...options, live: true, exec: () => ({ status: 1 }) }), /Acton 1.1.0/);
  await chmod(envFile, 0o644);
  await assert.rejects(checkRunner(options), /mode 600/);
  await symlink(envFile, join(dir, 'link'));
  await assert.rejects(checkRunner({ envFile: join(dir, 'link') }), /ELOOP/);
});
