import { Address, Box, Heading, Link, Row, Section, Text } from '@metamask/snaps-sdk/jsx';

import type { Hex } from './chain';
import {
  DECIBPS_PER_PERCENT,
  HYPE_DECIMALS,
  ORDER_DECIMALS,
  type CoreAction,
  type CoreReading,
  type DexIndex,
  type TokenInfo,
} from './corewriter';
import { count, exact, grouped, moment } from './format';
import type { Action, Dex, Mode, Network, Reading, Token } from './hyperliquid';

const DOCS = 'https://hyperliquid.gitbook.io/hyperliquid-docs';
const PAGE = {
  apiWallets: `${DOCS}/for-developers/api/nonces-and-api-wallets`,
  builderCodes: `${DOCS}/trading/builder-codes`,
  exchange: `${DOCS}/for-developers/api/exchange-endpoint`,
  staking: `${DOCS}/hypercore/staking`,
  multiSig: `${DOCS}/hypercore/multi-sig`,
  linking: `${DOCS}/trading/fees#staking-linking`,
  modes: `${DOCS}/trading/account-abstraction-modes`,
  coreWriter: `${DOCS}/for-developers/hyperevm/interacting-with-hypercore`,
};

type Value = string | { address: Hex };
type Panel = { title: string; lead: string; rows: [string, Value][]; docs?: string[]; page: string };

const NETWORK: Record<Network, string> = { Mainnet: 'Hyperliquid mainnet', Testnet: 'Hyperliquid testnet' };
const MODE: Record<Mode, string> = { unifiedAccount: 'Unified account', portfolioMargin: 'Portfolio margin', disabled: 'Standard' };
const HYPE = (wei: bigint) => `${exact(wei, HYPE_DECIMALS)} HYPE`;
const a = (address: Hex) => ({ address });

const AGENT_DOCS = [
  "An API wallet signs on behalf of the account that approves it and any of that account's sub-accounts.",
  'Approving a builder fee needs the main wallet. An API wallet cannot sign it.',
];

function dexName(d: Dex) {
  if (d.kind === 'perps') return 'Perps, default DEX';
  if (d.kind === 'spot') return 'Spot';
  return `Perps, ${d.name} DEX`;
}

function tokenRows(t: Token): [string, Value][] {
  return t.id ? [['Token ID', t.id]] : [];
}

function action(x: Action): Panel {
  switch (x.type) {
    case 'approveAgent':
      return {
        title: 'Approve an API wallet',
        lead: 'This lets the address below sign actions for your Hyperliquid account.',
        rows: [
          ['API wallet', a(x.agent)],
          ['Name', x.name ?? 'None'],
          ['Expires', (x.expires !== null && moment(x.expires)) || 'Not set in this request'],
        ],
        docs: [
          ...AGENT_DOCS,
          x.name
            ? `Approving it removes any API wallet already named "${x.name}".`
            : "Approving it removes the account's current unnamed API wallet, if there is one.",
        ],
        page: PAGE.apiWallets,
      };
    case 'approveBuilderFee':
      return {
        title: 'Approve a builder fee',
        lead: 'This lets the builder below charge a fee on orders it sends for your Hyperliquid account, up to the rate shown.',
        rows: [
          ['Builder', a(x.builder)],
          ['Maximum fee', x.maxFeeRate],
        ],
        docs: [
          'Builders receive this fee on fills of orders they send for you, at most 0.1% on perps and 1% on spot.',
          'An approval can be revoked at any time.',
        ],
        page: PAGE.builderCodes,
      };
    case 'usdSend':
      return {
        title: 'Send USDC',
        lead: 'This sends USDC from your Hyperliquid account to the address below.',
        rows: [
          ['To', a(x.destination)],
          ['Amount', `${grouped(x.amount)} USDC`],
        ],
        page: PAGE.exchange,
      };
    case 'spotSend':
      return {
        title: `Send ${x.token.name}`,
        lead: 'This sends a spot token from your Hyperliquid account to the address below.',
        rows: [['To', a(x.destination)], ['Amount', `${grouped(x.amount)} ${x.token.name}`], ...tokenRows(x.token)],
        page: PAGE.exchange,
      };
    case 'withdraw':
      return {
        title: 'Withdraw USDC',
        lead: 'This withdraws USDC from your Hyperliquid account to the address below.',
        rows: [
          ['To', a(x.destination)],
          ['Amount', `${grouped(x.amount)} USDC`],
        ],
        page: PAGE.exchange,
      };
    case 'usdClassTransfer':
      return {
        title: x.toPerp ? 'Move USDC from spot to perps' : 'Move USDC from perps to spot',
        lead: x.subAccount
          ? "This moves USDC between the spot and perps balances of the sub-account below."
          : 'This moves USDC between your own spot and perps balances.',
        rows: [['Amount', `${grouped(x.amount)} USDC`], ...(x.subAccount ? ([['Sub-account', a(x.subAccount)]] as [string, Value][]) : [])],
        page: PAGE.exchange,
      };
    case 'sendAsset':
      return {
        title: `Send ${x.token.name}`,
        lead: 'This moves a token out of the balance shown and sends it to the address below.',
        rows: [
          ['To', a(x.destination)],
          ['Amount', `${grouped(x.amount)} ${x.token.name}`],
          ['From', dexName(x.from)],
          ['Into', dexName(x.to)],
          ...(x.subAccount ? ([['From sub-account', a(x.subAccount)]] as [string, Value][]) : []),
          ...tokenRows(x.token),
        ],
        page: PAGE.exchange,
      };
    case 'userDexAbstraction':
      return {
        title: x.enabled ? 'Turn on DEX abstraction' : 'Turn off DEX abstraction',
        lead: 'This changes the account mode of the account below.',
        rows: [
          ['Account', a(x.user)],
          ['DEX abstraction', x.enabled ? 'On' : 'Off'],
        ],
        docs: ['DEX abstraction is a discontinued mode.'],
        page: PAGE.modes,
      };
    case 'userSetAbstraction':
      return {
        title: 'Change account mode',
        lead: "An account's mode decides how its spot and perps balances interact. This sets the mode of the account below.",
        rows: [
          ['Account', a(x.user)],
          ['Mode', MODE[x.mode]],
        ],
        page: PAGE.modes,
      };
    case 'tokenDelegate':
      return x.undelegate
        ? {
            title: 'Unstake HYPE from a validator',
            lead: 'This undelegates HYPE from the validator below.',
            rows: [
              ['Validator', a(x.validator)],
              ['Amount', HYPE(x.wei)],
            ],
            docs: ['Undelegated HYPE returns to your staking balance at once.'],
            page: PAGE.staking,
          }
        : {
            title: 'Stake HYPE with a validator',
            lead: 'This delegates HYPE from your staking balance to the validator below.',
            rows: [
              ['Validator', a(x.validator)],
              ['Amount', HYPE(x.wei)],
            ],
            docs: ['A delegation to a validator is locked for 1 day.'],
            page: PAGE.staking,
          };
    case 'cDeposit':
      return {
        title: 'Move HYPE into staking',
        lead: 'This moves HYPE from your spot balance into your staking balance.',
        rows: [['Amount', HYPE(x.wei)]],
        page: PAGE.staking,
      };
    case 'cWithdraw':
      return {
        title: 'Move HYPE out of staking',
        lead: 'This moves HYPE from your staking balance back to spot.',
        rows: [['Amount', HYPE(x.wei)]],
        docs: ['A move from staking to spot waits 7 days in the unstaking queue.'],
        page: PAGE.staking,
      };
    case 'convertToMultiSigUser':
      if (!x.signers) {
        return {
          title: 'Convert back to a normal account',
          lead: 'This turns the multi-sig account back into a normal account.',
          rows: [],
          page: PAGE.multiSig,
        };
      }
      return {
        title: 'Convert to a multi-sig account',
        lead: `After this, ${x.signers.threshold} of the ${x.signers.users.length} users below must sign every action of the account.`,
        rows: [
          ['Signatures needed', `${x.signers.threshold} of ${x.signers.users.length}`],
          ...x.signers.users.map((u, i): [string, Value] => [`Authorized user ${i + 1}`, a(u)]),
        ],
        docs: [
          'Every action of a multi-sig account must then be sent through multi-sig. CoreWriter does not work for it.',
          'The HyperEVM side of the account stays controlled by the original wallet.',
        ],
        page: PAGE.multiSig,
      };
    case 'sendMultiSig':
      return {
        title: 'Approve a multi-sig action',
        lead: 'This approves an action for a multi-sig account. The request carries only a hash of that action, so Sapper cannot read what it does.',
        rows: [],
        page: PAGE.multiSig,
      };
    case 'sendToEvmWithData':
      return {
        title: `Send ${x.token.name} out of HyperCore`,
        lead: 'This sends a token from your Hyperliquid account to the recipient below, with data for the receiving contract.',
        rows: [
          ['Recipient', x.encoding === 'hex' ? a(x.recipient as Hex) : x.recipient],
          ['Amount', `${grouped(x.amount)} ${x.token.name}`],
          ['From', dexName(x.from)],
          ['Destination chain ID', String(x.chainId)],
          ['Gas limit', count(x.gasLimit)],
          ['Data', x.dataBytes === 0 ? 'None' : `${count(x.dataBytes)} bytes`],
          ...tokenRows(x.token),
        ],
        docs: ["The token's linked contract receives this data through coreReceiveWithData."],
        page: PAGE.exchange,
      };
    case 'linkStakingUser':
      return {
        title: x.finalize ? 'Finalize a staking link' : 'Link a staking account',
        lead: x.finalize
          ? 'This completes a link with your account as the staking account of the trading account below.'
          : 'This asks to link your account, as the trading account, to the staking account below.',
        rows: [[x.finalize ? 'Trading account' : 'Staking account', a(x.user)]],
        docs: [
          'A link is permanent.',
          'Once linked, the staking account can move all funds from the trading account to itself in one irreversible transaction.',
        ],
        page: PAGE.linking,
      };
    case 'stakingLinkDisableTradingUser':
      return {
        title: 'Lock a linked trading account',
        lead: 'A staking account sends this against the trading account linked to it.',
        rows: [['Trading account', a(x.tradingUser)]],
        docs: [
          'This makes the trading account unusable and locks its funds.',
          'A year later the funds move to the staking account. It cannot be undone.',
        ],
        page: PAGE.linking,
      };
  }
}

const value = (v: Value) => (typeof v === 'string' ? <Text>{v}</Text> : <Address address={v.address} />);

function layout(p: Panel, extra: { network?: string; account?: Value; multiSig?: { account: Hex; sender: Hex } | null }, footer: string) {
  const rows: [string, Value][] = [
    ...(extra.account ? ([['For account', extra.account]] as [string, Value][]) : []),
    ...p.rows,
    ...(extra.network ? ([['Network', extra.network]] as [string, Value][]) : []),
  ];
  return (
    <Box>
      <Heading>{p.title}</Heading>
      <Text>{p.lead}</Text>
      {rows.length ? (
        <Section>
          {rows.map(([label, v]) => (
            <Row label={label}>{value(v)}</Row>
          ))}
        </Section>
      ) : null}
      {extra.multiSig ? (
        <Section>
          <Row label="Multi-sig account">
            <Address address={extra.multiSig.account} />
          </Row>
          <Row label="Sent by">
            <Address address={extra.multiSig.sender} />
          </Row>
          <Text size="sm">You are signing as one of this account's authorized users.</Text>
        </Section>
      ) : null}
      {p.docs ? (
        <Section>
          <Heading size="sm">What Hyperliquid's docs say</Heading>
          {p.docs.map((line) => (
            <Text>{line}</Text>
          ))}
        </Section>
      ) : null}
      <Text color="muted" size="sm">
        {footer} <Link href={p.page}>Hyperliquid's docs</Link>
      </Text>
    </Box>
  );
}

const line = (text: string) => (
  <Box>
    <Text>{text}</Text>
  </Box>
);

export function renderSignature(reading: Reading) {
  switch (reading.kind) {
    case 'other':
      return line('Sapper describes Hyperliquid signature requests. It has nothing to add to this one.');
    case 'unreadable':
      return line('This is a Hyperliquid signature request, but a field Sapper needs is missing or malformed, so it shows nothing more.');
    case 'unknown':
      return line(`This is a Hyperliquid signature request of a kind Sapper has no description for: ${reading.primaryType}.`);
    case 'exchange':
      return layout(
        {
          title: 'Hyperliquid exchange action',
          lead: 'This signs an exchange action, such as an order or a cancel. Its contents are a hash, so Sapper cannot read what it does.',
          rows: [],
          page: PAGE.exchange,
        },
        { network: NETWORK[reading.network] },
        'Decoded on your device from the request itself.',
      );
    case 'action':
      return layout(action(reading.action), { network: NETWORK[reading.network], multiSig: reading.multiSig }, 'Decoded on your device from the request itself.');
  }
}

const coreDex = (d: DexIndex) => (d === 'spot' ? 'Spot' : `Perp DEX ${d}`);

function tokenValue(index: bigint, wei: bigint, info: TokenInfo | null, maximum?: string): [string, Value][] {
  const amount = wei === 0n && maximum ? maximum : info ? `${exact(wei, info.weiDecimals)} ${info.name}` : `${count(wei)} in raw units`;
  return [
    ['Token', info ? `${info.name}, index ${index}` : `Index ${index}`],
    ['Amount', amount],
  ];
}

function core(x: CoreAction, token: TokenInfo | null): Panel {
  const page = PAGE.coreWriter;
  switch (x.type) {
    case 'limitOrder':
      return {
        title: 'Limit order',
        lead: 'This transaction requests a limit order on HyperCore.',
        rows: [
          ['Asset index', String(x.asset)],
          ['Side', x.isBuy ? 'Buy' : 'Sell'],
          ['Limit price', exact(x.limitPx, ORDER_DECIMALS)],
          ['Size', exact(x.sz, ORDER_DECIMALS)],
          ['Time in force', x.tif],
          ['Reduce only', x.reduceOnly ? 'Yes' : 'No'],
          ['Client order ID', x.cloid === 0n ? 'None' : `0x${x.cloid.toString(16).padStart(32, '0')}`],
        ],
        page,
      };
    case 'vaultTransfer':
      return {
        title: x.isDeposit ? 'Deposit into a vault' : 'Withdraw from a vault',
        lead: `This transaction requests a vault ${x.isDeposit ? 'deposit' : 'withdrawal'} on HyperCore.`,
        rows: [
          ['Vault', a(x.vault)],
          ['Amount', `${count(x.usd)} in raw units`],
        ],
        page,
      };
    case 'tokenDelegate':
      return {
        title: x.undelegate ? 'Unstake HYPE from a validator' : 'Stake HYPE with a validator',
        lead: `This transaction requests ${x.undelegate ? 'an undelegation from' : 'a delegation to'} the validator below.`,
        rows: [
          ['Validator', a(x.validator)],
          ['Amount', HYPE(x.wei)],
        ],
        page,
      };
    case 'stakingDeposit':
      return { title: 'Move HYPE into staking', lead: 'This transaction requests a move of HYPE from spot into staking.', rows: [['Amount', HYPE(x.wei)]], page };
    case 'stakingWithdraw':
      return { title: 'Move HYPE out of staking', lead: 'This transaction requests a move of HYPE from staking back to spot.', rows: [['Amount', HYPE(x.wei)]], page };
    case 'spotSend':
      return {
        title: 'Spot send',
        lead: 'This transaction requests a spot token transfer on HyperCore to the address below.',
        rows: [['To', a(x.destination)], ...tokenValue(x.token, x.wei, token)],
        page,
      };
    case 'usdClassTransfer':
      return {
        title: x.toPerp ? 'Move USDC from spot to perps' : 'Move USDC from perps to spot',
        lead: 'This transaction requests a move of USDC between spot and perps.',
        rows: [['Amount', `${count(x.ntl)} in raw units`]],
        page,
      };
    case 'finalizeEvmContract':
      return {
        title: 'Finalize an EVM contract link',
        lead: "This transaction requests the final step of linking a token to its HyperEVM contract.",
        rows: [
          ['Token index', String(x.token)],
          ['Variant', x.variant],
          ...(x.variant === 'Create' ? ([['Create nonce', String(x.createNonce)]] as [string, Value][]) : []),
        ],
        page,
      };
    case 'addApiWallet':
      return {
        title: 'Add an API wallet',
        lead: 'This lets the address below sign actions for the sending account on HyperCore.',
        rows: [
          ['API wallet', a(x.wallet)],
          ['Name', x.name || 'None, so it becomes the main API wallet'],
        ],
        docs: AGENT_DOCS,
        page: PAGE.apiWallets,
      };
    case 'cancelByOid':
      return {
        title: 'Cancel an order',
        lead: 'This transaction requests that an order be cancelled by its order ID.',
        rows: [
          ['Asset index', String(x.asset)],
          ['Order ID', String(x.oid)],
        ],
        page,
      };
    case 'cancelByCloid':
      return {
        title: 'Cancel an order',
        lead: 'This transaction requests that an order be cancelled by its client order ID.',
        rows: [
          ['Asset index', String(x.asset)],
          ['Client order ID', `0x${x.cloid.toString(16).padStart(32, '0')}`],
        ],
        page,
      };
    case 'approveBuilderFee':
      return {
        title: 'Approve a builder fee',
        lead: 'This lets the builder below charge a fee on orders it sends for the sending account, up to the rate shown.',
        rows: [
          ['Builder', a(x.builder)],
          ['Maximum fee', `${exact(x.maxFeeRate, DECIBPS_PER_PERCENT)}%`],
        ],
        page: PAGE.builderCodes,
      };
    case 'sendAsset':
      return {
        title: 'Send asset',
        lead: 'This transaction requests a token transfer on HyperCore to the address below.',
        rows: [
          ['To', a(x.destination)],
          ...tokenValue(x.token, x.wei, token),
          ['From', coreDex(x.sourceDex)],
          ['Into', coreDex(x.destinationDex)],
          ...(x.subAccount ? ([['From sub-account', a(x.subAccount)]] as [string, Value][]) : []),
        ],
        page,
      };
    case 'borrowLend':
      return {
        title: x.operation === 'Supply' ? 'Supply to borrow and lend' : 'Withdraw from borrow and lend',
        lead: `This transaction requests a borrow and lend ${x.operation === 'Supply' ? 'supply' : 'withdrawal'} on HyperCore.`,
        rows: tokenValue(x.token, x.wei, token, 'Maximum'),
        page,
      };
    case 'setAbstraction':
      return {
        title: 'Change account mode',
        lead: 'This transaction requests a new account mode for the account below.',
        rows: [
          ['Account', a(x.user)],
          ['Mode', MODE[x.mode]],
        ],
        page,
      };
    case 'outcome':
      return {
        title: 'Outcome operation',
        lead: 'This transaction requests an outcome token operation on HyperCore.',
        rows: [
          ['Operation', x.operation],
          ['Question', String(x.question)],
          ['Outcome', String(x.outcome)],
          ['Amount', x.wei === 0n && x.operation !== 'SplitOutcome' && x.operation !== 'NegateOutcome' ? 'Maximum' : `${count(x.wei)} in raw units`],
        ],
        page,
      };
  }
}

const CORE_FOOTER = 'Decoded on your device from the transaction data. Sapper cannot tell what HyperCore will do with it.';

export function renderCore(reading: CoreReading, network: string, from: string | undefined) {
  switch (reading.kind) {
    case 'call':
      return line("This transaction calls Hyperliquid's CoreWriter contract with a function other than sendRawAction. Sapper shows nothing more.");
    case 'malformed':
      return line("This transaction calls Hyperliquid's CoreWriter contract, but its data does not match the published action encoding, so Sapper shows nothing more.");
    case 'version':
      return line(`This transaction sends a CoreWriter action in encoding version ${reading.version}. Hyperliquid documents version 1 only, so Sapper shows nothing more.`);
    case 'unknown':
      return line(`This transaction sends HyperCore action ${reading.id}, which is not in Hyperliquid's published action list. Sapper shows nothing more.`);
    case 'action': {
      const sender = typeof from === 'string' && /^0x[0-9a-fA-F]{40}$/u.test(from) ? a(from.toLowerCase() as Hex) : undefined;
      return layout(core(reading.action, reading.token), { account: sender, network }, CORE_FOOTER);
    }
  }
}
