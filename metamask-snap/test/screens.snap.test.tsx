// Saves the UI trees the Snap returns, for scripts/screenshots.mjs. Runs only when SNAP_UI_DIR is set.
import { describe, it } from '@jest/globals';
import { installSnap } from '@metamask/snaps-jest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { chainId, home } from './home';
import { forwardTo } from './rpc';
import { readStack } from './stack';

const dir = process.env.SNAP_UI_DIR;
const stack = readStack();
const HOME_CHAIN = `eip155:${chainId}`;

const cases: [string, `0x${string}`, string][] = [
  ['watched', stack.watched, HOME_CHAIN],
  ['empty-pot', stack.emptyPot, HOME_CHAIN],
  ['not-watched', stack.unwatched, HOME_CHAIN],
  ['opted-out', stack.optedOut, HOME_CHAIN],
  ['other-network', stack.watched, 'eip155:1'],
];

(dir ? describe : describe.skip)('insight screens', () => {
  it.each(cases)('%s', async (name, to, on) => {
    const snap = await installSnap();
    snap.mockJsonRpc(forwardTo(stack.url) as Parameters<typeof snap.mockJsonRpc>[0]);
    const response = await snap.onTransaction({ chainId: on, to, from: stack.client, data: '0x', value: '0x0' });
    mkdirSync(dir!, { recursive: true });
    const screen = { to, network: on === HOME_CHAIN ? home.network : 'Ethereum', home, content: response.getInterface().content };
    writeFileSync(join(dir!, `${name}.json`), JSON.stringify(screen, null, 2));
  });
});
