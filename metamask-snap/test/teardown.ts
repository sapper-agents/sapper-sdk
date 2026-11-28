import { rmSync } from 'node:fs';

import { readStack, stackFile } from './stack';

export default async function teardown() {
  try {
    process.kill(readStack().pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  rmSync(stackFile(), { force: true });
}
