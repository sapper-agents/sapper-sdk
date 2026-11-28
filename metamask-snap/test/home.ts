import { DEPLOYMENT } from '../src/deployment';

// What a build for each home chain must say and do. Written out here rather than read from the
// generated module, so a wrong entry in the generator fails a test.
export const HOMES: Record<number, { network: string; asset: string; chainIdHex: string; explorer: string; rpc: string }> = {
  4663: {
    network: 'Robinhood Chain',
    asset: 'USDG',
    chainIdHex: '0x1237',
    explorer: 'https://robinhoodchain.blockscout.com',
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
  },
  99901: {
    network: 'Elysium',
    asset: 'USDC',
    chainIdHex: '0x1863d',
    explorer: 'https://elysium.kinetiq.xyz',
    rpc: 'https://rpc.elysium.kinetiq.xyz',
  },
};

export const chainId: number = DEPLOYMENT.chainId;
export const home = HOMES[chainId]!;
export const otherHome = chainId === 4663 ? 99901 : 4663;

// How the panel names each of Sapper's contracts.
export const NAMES: Record<string, string> = {
  SapperScope: 'scope registry',
  SapperBountyPot: 'bounty pot',
  SapperSettlementGate: 'settlement contract',
  SapperCheckerNet: 'Checker network',
  SapperReceiptLog: 'receipt log',
  SapperValidationRegistry: 'validation registry',
  SapperBurnBuffer: 'burn buffer',
  SapperOperators: 'operator registry',
  SapperBoost: 'boost contract',
  SapperFixBond: 'fix bond contract',
  SapperJobs: 'job escrow',
};
