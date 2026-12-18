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

test('operator emergency guidance only targets the private production Wrangler', async () => {
  const source = await readFile(join(root, 'operations/emergency.mjs'), 'utf8');
  assert.doesNotMatch(source, /backend\/wrangler\.toml/);
  assert.doesNotMatch(source, /wrangler\.toml production/);
  const deployLines = source.split('\n').filter(line => line.includes('npx wrangler deploy'));
  assert.ok(deployLines.length >= 3);
  for (const line of deployLines) assert.match(line, /--config wrangler\.production\.toml/);
});
