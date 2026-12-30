// Local fixtures only. Regeneration replaces both test files, never saves the secret.
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoardExporter, mondayUTC } from './t9-board.mjs';

export function sampleSource(asOf) {
  const monday = mondayUTC(asOf);
  const teams = Array.from({length: 1000}, (_, i) => ({
    id: 'T-' + (1001 + i), name: i === 4 ? '潮汐社' : '模拟战队 ' + (1001 + i),
    avatar: i === 4 ? 16 : 2 + i % 19, verified: true, public: true
  }));
  const events = [];
  for (let i = 0; i < 20_000; i++) {
    const index = i < 10_000 ? 0 : 1 + (i - 10_000) % 999;
    const event = {kind: 'challenge', account: 'sample-' + i, teamId: teams[index].id, verifiedAtStart: true,
      joinedAt: monday - 86_400_000, startedAt: monday - 1000, confirmedAt: monday,
      valid: true, result: i % 2 ? 'win' : 'loss'};
    // Deliberate out-of-order interference, even at the first millisecond of Monday.
    events.push({...event, teamId: teams[(index + 1) % 1000].id, startedAt: monday,
      confirmedAt: Math.min(asOf, monday + 1)}, event, {...event});
  }
  return {asOf, complete: true, teams, events};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = fileURLToPath(new URL('../output/t9-rc2/board/', import.meta.url));
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const asOf = Date.now();
  const {envelope, report} = createBoardExporter(privateKey)(sampleSource(asOf));
  const file = join(dir, 'sample-board.json'), key = join(dir, 'test-public.pem');
  await mkdir(dir, {recursive: true});
  const temp = join(dir, '.sample-writing');
  await mkdir(temp); // Two CLI runs must not interleave different key pairs.
  try {
    await writeFile(join(temp, 'feed'), envelope);
    await writeFile(join(temp, 'key'), publicKey.export({type: 'spki', format: 'pem'}));
    await rename(join(temp, 'key'), key);
    await rename(join(temp, 'feed'), file);
  } finally {
    await rm(temp, {recursive: true, force: true});
  }
  console.log(JSON.stringify({synthetic: true, asOf: new Date(asOf).toISOString(), file, key, ...report}));
}
