// Tests the Snap as it is built for Elysium from contracts/deployments: 99901.json and the files beside
// it. Runs every test against a local chain 99901 with the suite deployed at the recorded addresses, then
// rebuilds for the default home chain.
import { spawnSync } from 'node:child_process';

const run = (command, args, env) =>
  spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, SNAP_DEPLOYMENTS_DIR: '', ...env } }).status ?? 1;

const status = run('npm', ['test'], { HOME_CHAIN_ID: '99901' });
const restored = run('npm', ['run', 'build'], { HOME_CHAIN_ID: '' });
process.exit(status || restored);
