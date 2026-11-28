# Sapper SDK

Client code for [Sapper](https://sapperagents.com). Your agents and builds use it to check a contract before they
touch it, and to buy a one-off scan of a contract you control. Operators use it to replay findings and vote on them.

Sapper watches contracts their owners opt in. Its agents attack every change on a private fork, staked Checkers replay
each finding, and bounties settle from the owner's pot on chain.

Sapper settles on Elysium (chain 99901): bounty pots hold USDC, and Checkers stake $SAPR. The TypeScript packages
install from npm. The Python packages are not on PyPI yet, and their READMEs show how to install them from a clone.
[sapperagents.com/status](https://sapperagents.com/status) shows what runs today.

## Packages

| Folder | Package | What you get |
| --- | --- | --- |
| [`agents/typescript/client`](agents/typescript/client) | `@sapper-agents/client` | A TypeScript client, with tools for the OpenAI Agents SDK: check a contract's watch status, buy a scan, open the sealed report. |
| [`agents/typescript/agentkit`](agents/typescript/agentkit) | `@sapper-agents/agentkit` | The same actions for Coinbase AgentKit. |
| [`agents/typescript/plugin-sapper`](agents/typescript/plugin-sapper) | `@sapper-agents/plugin-sapper` | An ElizaOS plugin that tells the agent whether Sapper watches a contract before it acts. |
| [`agents/python/sapper-agents`](agents/python/sapper-agents) | `sapper-agents` | The Python client, with tools for the OpenAI Agents SDK. |
| [`agents/python/langchain-sapper`](agents/python/langchain-sapper) | `langchain-sapper` | LangChain tools and a toolkit. |
| [`mcp`](mcp) | `@sapper-agents/mcp` | A local MCP server for clients that cannot reach Sapper's hosted one, and helpers that sign and open reports with your own key. |
| [`hardhat`](hardhat) | `@sapper-agents/hardhat-sapper` | `npx hardhat sapper`: Sapper attacks your contracts on a private fork before you deploy them. |
| [`operator`](operator) | `@sapper-agents/operator` | Run a Checker that replays findings and votes on them, or claim findings as a Breaker operator. |
| [`metamask-snap`](metamask-snap) | `@sapper-agents/snap` | A MetaMask Snap that shows, before you confirm a transaction on Elysium, whether the contract is watched and what its bounty pot holds. |
| [`clear-signing`](clear-signing) | | ERC-7730 descriptors so wallets that read the Clear Signing registry show Sapper transactions in plain words. |

`agents/test-vectors.json` pins the report key derivation both agent clients share. The replay engine on its own, with
the bundle and rule formats, is in [sapper-replay](https://github.com/sapper-agents/sapper-replay); the contracts are in
[sapper-contracts](https://github.com/sapper-agents/sapper-contracts); the GitHub Action is
[sapper-action](https://github.com/sapper-agents/sapper-action).

## Tests

Each package runs its own tests; CI runs every one of them. Clone with the contracts submodule, which the operator kit
and the Snap deploy on a local chain:

```sh
git clone --recurse-submodules https://github.com/sapper-agents/sapper-sdk.git
```

| Package | Needs | Run |
| --- | --- | --- |
| `agents/typescript` | Node 24, Bun 1.3 | `npm ci && npm run build && npm test && npm run typecheck` |
| `agents/python` | Python 3.12, [uv](https://docs.astral.sh/uv/) | see [agents/README.md](agents/README.md) |
| `mcp` | Node 20+ | `npm ci && npm test` |
| `hardhat` | Node 22, Bun 1.3 | `npm ci && npm test` |
| `operator` | Bun 1.3, Foundry v1.8.1 | see [operator/README.md](operator/README.md#tests) |
| `metamask-snap` | Node 24, Bun 1.3, Foundry v1.8.1 | `(cd ../contracts && forge soldeer install) && npm ci && npm test && npm run test:robinhood` |
| `clear-signing` | Python 3.12, Node 22, `jq`, Foundry v1.8.1 | `./prepare.sh <registry checkout>`, then `python3 check-abi.py 4663=<sapper-contracts v1.0.0 build> 99901=../contracts` (see [clear-signing/README.md](clear-signing/README.md)) |

No test needs Sapper's API, an RPC endpoint or a funded key. The clear-signing checks read the verified contracts from Sourcify.

## Maintainers

[MAINTAINERS.md](MAINTAINERS.md) says which path of Sapper's main repository each folder mirrors and how to sync.

Publishing is done by hand, from a clean checkout of `main` with CI green. Publish `@sapper-agents/client` before the
packages that depend on it.

**npm.** The account must belong to the `sapper-agents` organisation. The operator kit and Snap tests deploy Sapper's
contracts from the submodule and the fixtures, so build those first:

```sh
git clone --recurse-submodules https://github.com/sapper-agents/sapper-sdk.git && cd sapper-sdk
(cd contracts && forge soldeer install && forge build)
forge build --root fixtures

(cd agents/typescript && npm ci && npm publish -w client --access public && npm publish -w agentkit --access public && npm publish -w plugin-sapper --access public)
(cd mcp && npm ci && npm test && npm publish --access public)
(cd hardhat && npm ci && npm test && npm publish --access public)
(cd operator && bun install --frozen-lockfile && bun test && npm publish --access public)
(cd metamask-snap && npm ci && npm test && npm publish)
```

`prepublishOnly` builds and tests the agent packages; `prepack` builds the Hardhat plugin; the Snap's
`prepublishOnly` refuses a build that does not come from `contracts/deployments`. The Snap asks only for permissions
MetaMask exempts from its allowlist, so the extension installs it from npm. A listing in the MetaMask Snaps Directory,
where people find Snaps, is a separate submission once it is on npm.

**PyPI.** With a PyPI token in `UV_PUBLISH_TOKEN`:

```sh
cd agents/python
uv build --out-dir dist/sapper-agents sapper-agents && uv publish dist/sapper-agents/*
uv build --out-dir dist/langchain-sapper langchain-sapper && uv publish dist/langchain-sapper/*
```

**Clear Signing registry.** The descriptors go in by a pull request to `ethereum/clear-signing-erc7730-registry` that
adds `registry/sapper/`, after `prepare.sh` passes against its current `master`.

## License

MIT. See [LICENSE](LICENSE). Each package carries its own copy.
