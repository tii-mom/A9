import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { preflight } from '../preflight.mjs';
import { scanForSecrets } from '../secret-scan.mjs';
import { formatTonAddress } from '../../backend/src/ton-address.mjs';

const root = resolve(import.meta.dirname, '../..');
const sha = text => createHash('sha256').update(text).digest('hex');
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'a9-safety-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

test('scan checks the staged copy, deleted files, test fixtures, commit text and the advertised CLI', async t => {
  const dir = await scratch(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir });
  git('init', '-q');
  const secret = 'private' + '_key=' + 'a'.repeat(42);
  await mkdir(join(dir, 'tests'));
  const file = join(dir, 'tests/fixture.txt');
  await writeFile(file, secret);
  const untracked = await scanForSecrets(dir, { useGit: true });
  assert.deepEqual(untracked.findings, [{ file: 'tests/fixture.txt', rule: 'hardcoded-secret-assignment' }]);
  git('add', '.');
  await writeFile(file, 'clean');
  const staged = await scanForSecrets(dir, { useGit: true });
  assert.deepEqual(staged.findings.map(f => f.rule), ['hardcoded-secret-assignment']);
  git('commit', '-qm', secret);
  git('rm', '-fq', 'tests/fixture.txt');
  await writeFile(join(dir, 'plain'), 'clean');
  git('add', '.');
  git('commit', '-qm', 'clean');
  const cli = (...args) => spawnSync(process.execPath, ['operations/secret-scan.mjs', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(cli('--git', dir).status, 0);
  const result = cli(dir, '--git', '--history');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /tests\/fixture.txt: hardcoded-secret-assignment/);
  assert.match(result.stdout, /commit: hardcoded-secret-assignment/);
  assert.ok(!result.stdout.includes(secret));
  const shallow = await scratch(t);
  git('clone', '-q', '--depth=1', 'file://' + dir, shallow);
  assert.match(cli('--git', '--history', shallow).stderr, /shallow repository/);
});

test('batch reader handles empty objects, binary data, large split payloads and missing objects', async t => {
  const dir = await scratch(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  await writeFile(join(dir, 'a'), '');
  const pattern = 'private' + '_key=' + 'b'.repeat(42);
  const payload = Buffer.concat([Buffer.alloc(1024 * 1024 - 4), Buffer.from(pattern + '\n\0')]);
  await writeFile(join(dir, 'b.bin'), payload);
  await writeFile(join(dir, 'c'), 'tail');
  git('add', '.');
  await writeFile(join(dir, 'b.bin'), 'clean');
  const result = await scanForSecrets(dir, { useGit: true });
  assert.equal(result.gitObjects, 3);
  assert.deepEqual(result.findings, [{ file: 'b.bin', rule: 'hardcoded-secret-assignment',
    object: git('rev-parse', ':b.bin').toString().trim() }]);
  const missing = git('rev-parse', ':c').toString().trim().replace(/^./, c => c === '0' ? '1' : '0');
  git('update-index', '--cacheinfo', '100644', missing, 'c');
  await assert.rejects(scanForSecrets(dir, { useGit: true }), /incomplete Git object scan/);
});

test('production manifest binds reviewed private Wrangler and rejects all role/contract collisions', async t => {
  const dir = await scratch(t);
  const configPath = join(dir, 'ops.json'), wranglerPath = join(dir, 'worker.toml');
  const cfg = JSON.parse(await readFile(join(root, 'operations/config/mainnet.example.json'), 'utf8'));
  cfg.exampleOnly = false;
  for (const [name, role] of Object.entries(cfg.roles)) {
    role.placeholder = false;
    role.address = '0:' + sha(name);
  }
  await writeFile(configPath, JSON.stringify(cfg));
  const master = '0:' + sha('master'), controller = '0:' + sha('controller');
  const w = (await readFile(join(root, 'backend/wrangler.toml'), 'utf8'))
    .replace('"a9-unconfigured"', '"a9-test"').replace('"REPLACE_NEW_A9_D1"', '"a9-ledger"')
    .replace('"REPLACE_NEW_A9_D1_ID"', '"12345678-1234-1234-1234-123456789abc"')
    .replace('A9_JETTON_MASTER_ADDRESS = ""', 'A9_JETTON_MASTER_ADDRESS = "' + master + '"')
    .replace('A9_ROUND_CONTROLLER_ADDRESS = ""', 'A9_ROUND_CONTROLLER_ADDRESS = "' + controller + '"')
    .replace('A9_TEAM_WALLET_ADDRESS = ""', 'A9_TEAM_WALLET_ADDRESS = "' + cfg.roles.teamWallet.address + '"')
    .replace('A9_PRESALE_HOT_WALLET_ADDRESS = ""', 'A9_PRESALE_HOT_WALLET_ADDRESS = "' + cfg.roles.presaleHotWallet.address + '"');
  const check = async text => {
    await writeFile(wranglerPath, text);
    return preflight({ requireProduction: true, configPath, wranglerPath });
  };
  const valid = await check(w);
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.equal(valid.manifest.wranglerSha256, sha(w));
  assert.equal(valid.manifest.lockfileSha256, sha(await readFile(join(root, '.github/ci-tools/pnpm-lock.yaml'))));
  assert.notEqual((await check(w.replace('"a9-test"', '"a9-other"'))).manifest.wranglerSha256, valid.manifest.wranglerSha256);
  for (const role of Object.values(cfg.roles)) {
    const friendly = formatTonAddress(0, Buffer.from(role.address.slice(2), 'hex'));
    assert.equal((await check(w.replace(master, role.address))).ok, false);
    assert.equal((await check(w.replace(controller, friendly))).ok, false);
  }
});

test('emergency plans require the correct stage and reviewed public Worker before deployment', async () => {
  const { getRunbook } = await import('../emergency.mjs');
  for (const [action, stage] of [['pause-new-orders','closed'], ['pause-all','closed'], ['resume','public']]) {
    const book = getRunbook(action);
    assert.equal(book.executed, false);
    assert.match(book.steps.join(' '), /a9-v175-prod-api.*src\/production-entry\.mjs.*FundingAlert/);
    assert.doesNotMatch(JSON.stringify(book), /wrangler\.production\.toml|backend\/wrangler\.toml/);
    const deployments = book.commands.filter(cmd => cmd.includes('wrangler deploy'));
    assert.equal(deployments.length, 1);
    const [guard, preflight, deploy] = deployments[0].split(' && ');
    assert.ok(guard.includes(`require("./operations/config/mainnet.public.json").launch?.stage !== "${stage}"`));
    assert.match(guard, /process\.exit\(1\)/);
    assert.equal(preflight, 'node operations/preflight.mjs --production --config operations/config/mainnet.public.json --wrangler backend/wrangler.public.toml');
    assert.equal(deploy, 'npx wrangler deploy --config backend/wrangler.public.toml --env production');
  }
});
