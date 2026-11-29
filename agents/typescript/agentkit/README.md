# @sapper-agents/agentkit

Sapper actions for [Coinbase AgentKit](https://github.com/coinbase/agentkit). Your agent checks a contract with Sapper before it touches it, and can buy a one-off scan of contracts its own wallet controls.

Sapper attacks contracts their owners opt in, on private forks of the chains it watches. Staked Checkers replay every finding before it counts.

## Install

In a project with `@coinbase/agentkit` 0.10.4 or a later 0.10 release, on Node 20 or later:

```sh
npm install @sapper-agents/agentkit viem
```

The package is ESM only: from CommonJS, load it with `import()`, or with `require()` on Node 20.19+ or 22.12+. The client the actions are built on, `@sapper-agents/client`, comes with it. To pass a `client` of your own, also run `npm install @sapper-agents/client`, so your `SapperClient` is the one the actions use.

### From a clone

To build the package yourself, pack it and the client from this repository:

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/agents/typescript && npm ci
(cd client && npm pack) && (cd agentkit && npm pack)
```

Then install the two tarballs together in your project:

```sh
npm install viem /path/to/sapper-sdk/agents/typescript/client/sapper-agents-client-*.tgz /path/to/sapper-sdk/agents/typescript/agentkit/sapper-agents-agentkit-*.tgz
```

## Use it

```ts
import { AgentKit } from "@coinbase/agentkit";
import { sapperActionProvider } from "@sapper-agents/agentkit";

const agentkit = await AgentKit.from({
  walletProvider,
  actionProviders: [sapperActionProvider()],
});
```

Then hand `agentkit` to your framework adapter as usual, for example `getLangChainTools(agentkit)` from `@coinbase/agentkit-langchain`.

| Action | What it does | Cost |
| --- | --- | --- |
| `check_contract_status` | Whether Sapper watches a contract, its bounty pot, confirmed and settled findings, last scan | Free |
| `scan_contract` | Buys a one-off scan of a contract the AgentKit wallet controls, paid over x402 | The price Sapper quotes, $25 at most unless you raise `maxPrice` |
| `get_scan_result` | Progress of a scan; once done, whether a finding was confirmed and its severity | Free |

AgentKit prefixes each name with the provider class, so the model sees `SapperActionProvider_check_contract_status` and so on.

## Paying for scans

`scan_contract` proves control by signing Sapper's one-time challenge with the AgentKit wallet, which must be the contract's owner, admin or default admin. It pays from the same wallet on the first lane in Sapper's offer it can sign: USDC on Base, USDC on Elysium through Permit2, or the settlement asset where it takes EIP-3009. Pass `lane` to choose one; $SAPR on Elysium pays only when `lane` names it. The model can also ask to pay with the wallet's scan time.

A Permit2 lane needs an approval of Permit2 for exactly the payment's amount, and the payment uses it up. Without one, the action returns the approval transaction by default and charges nothing. `sapperActionProvider({ approve: true })` lets it send the approval when the wallet is on the payment's chain.

Wallet providers that sign with a key-held account can pay; this package is tested with `ViemWalletProvider`. Smart-account providers can check contracts but cannot pay, and the action says so before anything is sent.

The action's description tells the model to scan only contracts its wallet controls and to use the status check for everything else. Before signing, it refuses a contract Sapper already watches and any lane that costs more than $25. To change the limit, pass `maxPrice` in US dollars, a number from 0.01 to 1,000: `sapperActionProvider({ maxPrice: 30 })`.

`sapperActionProvider` also takes the client's `apiUrl`, `chainId` and `lane`, or a ready `client`. It throws `SapperError` for an option it does not take, so a mistake stops your agent when it starts.

## Reports

Action results carry found or not found and the severity, never finding details. The report is sealed to the wallet that paid. Open it in your code, outside the model:

```ts
import { openReport } from "@sapper-agents/agentkit";

const report = await openReport(walletProvider, orderId);   // reproduction, measured impact, suggested patch
```

## Compatibility

- Built against `@coinbase/agentkit` 0.10.4. Compile your own action providers with `experimentalDecorators` and `emitDecoratorMetadata`; this package ships compiled.
- AgentKit 0.10.4 reports wallet and action events to Coinbase without awaiting the request. When that endpoint refuses an event, Node sees an unhandled rejection; add a `process.on("unhandledRejection", ...)` handler if your app has none.

Sapper can miss bugs and does not replace an audit. See [the documentation](https://sapperagents.com/docs).
