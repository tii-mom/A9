// Shared by the offline configuration check and LaunchAgent startup. No shell expansion.
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseEnv } from 'node:util';

export async function readRunnerEnv(file, { live = false, exec = spawnSync } = {}) {
  if (!file || !isAbsolute(file)) throw new Error('Runner environment file must be an absolute path');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let config;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) {
      throw new Error('Runner environment file must be owned by this user with mode 600');
    }
    config = parseEnv(await handle.readFile('utf8'));
  } finally { await handle.close(); }
  // launchd does not source interactive shell profiles. Resolve Acton consistently on every restart.
  const home = homedir();
  const env = { ...config, HOME: home, PATH: [join(home, '.acton/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':') };
  if (env.ACTON_WALLETS_FILE === '') delete env.ACTON_WALLETS_FILE;
  if (env.A9_PROTOCOL_ROOT) throw new Error('LaunchAgent must use the bundled v17.5 scripts');
  if (!live) return env;
  if (env.A9_NETWORK !== 'mainnet' || env.OPS_EXECUTE !== '1' || env.OPS_CONFIRM !== 'YES' || env.OPS_CONFIRM_MAINNET !== 'YES') {
    throw new Error('Live LaunchAgent requires explicit mainnet and all execution confirmations');
  }
  const tool = exec('acton', ['--version'], { env: { HOME: home, PATH: env.PATH }, encoding: 'utf8', timeout: 5000 });
  if (tool.status !== 0 || !/^acton 1\.1\.0(?:\s|$)/.test(tool.stdout)) throw new Error('Acton 1.1.0 required on Runner PATH');
  for (const script of ['presale-refund.tolk', 'presale-transfer.tolk']) {
    await access(new URL('../contracts/v17.5/scripts/' + script, import.meta.url), constants.R_OK);
  }
  if (env.ACTON_WALLETS_FILE) {
    if (!isAbsolute(env.ACTON_WALLETS_FILE)) throw new Error('ACTON_WALLETS_FILE requires an absolute path');
    await access(env.ACTON_WALLETS_FILE, constants.R_OK);
  }
  return env;
}
