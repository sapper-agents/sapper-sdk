// Writes the deployment files of a local Elysium into a folder: the launch-day scripts (treasury Safe,
// DeployElysium, boost, fix bond, jobs) run on a local chain with id 99901. For building and testing
// the Snap for Elysium at addresses other than the recorded ones: SNAP_DEPLOYMENTS_DIR=<folder>.
// bun scripts/local-deployment.ts <folder>
import { writeLocalDeployment } from '../test/stack';

const [out] = process.argv.slice(2);
if (!out) {
  console.error('usage: bun scripts/local-deployment.ts <folder>');
  process.exit(1);
}
for (const file of await writeLocalDeployment(out)) console.log(file);
