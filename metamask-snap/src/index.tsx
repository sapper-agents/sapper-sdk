import type { OnTransactionHandler } from '@metamask/snaps-sdk';

import { inspect } from './insight';
import { render } from './ui';

export const onTransaction: OnTransactionHandler = async ({ transaction, chainId }) => ({
  content: render(await inspect(ethereum, chainId, transaction.to as string | undefined)),
});
