import type { OnSignatureHandler, OnTransactionHandler } from '@metamask/snaps-sdk';

import { HYPEREVM, isCoreWriter, readCore } from './corewriter';
import { readTypedData } from './hyperliquid';
import { renderCore, renderSignature } from './hyperliquid-ui';
import { inspect } from './insight';
import { render } from './ui';

export const onTransaction: OnTransactionHandler = async ({ transaction, chainId }) => {
  const hyperEvm = HYPEREVM[chainId];
  if (hyperEvm && isCoreWriter(transaction.to)) {
    const reading = await readCore(ethereum, hyperEvm.chainIdHex, transaction.data);
    return { content: renderCore(reading, hyperEvm.name, transaction.from) };
  }
  return { content: render(await inspect(ethereum, chainId, transaction.to as string | undefined)) };
};

// Only typed data can be Hyperliquid's; MetaMask parses it for v3 and v4 before calling the Snap.
export const onSignature: OnSignatureHandler = async ({ signature }) => {
  const typed = signature.signatureMethod === 'eth_signTypedData_v3' || signature.signatureMethod === 'eth_signTypedData_v4';
  return { content: renderSignature(typed ? readTypedData(signature.data) : { kind: 'other' }) };
};
