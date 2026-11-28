// Tests the Snap as it is built for Elysium, without contracts/deployments/99901.json: deploys the
// launch-day contracts on a local chain 99901, builds from the files that deploy wrote, runs every
// test against the same local deployment, then rebuilds from contracts/deployments.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const committed = new URL('../../contracts/deployments/4663.json', import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'sapper-snap-elysium-'));
const run = (command, args, env = {}) =>
  spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, ...env } }).status ?? 1;

// The folder holds both chains' files, as contracts/deployments will: 99901.json is what makes Elysium home.
copyFileSync(committed, join(dir, '4663.json'));
let status = run('bun', ['scripts/local-deployment.ts', dir]);
if (status === 0) status = run('npm', ['test'], { SNAP_DEPLOYMENTS_DIR: dir, HOME_CHAIN_ID: '' });
const restored = run('npm', ['run', 'build'], { SNAP_DEPLOYMENTS_DIR: '' });
rmSync(dir, { recursive: true, force: true });
process.exit(status || restored);
