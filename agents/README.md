# Sapper for agent frameworks

Packages that let agents check a contract with Sapper before they touch it, and buy one-off scans of contracts their own wallet controls.

**Availability.** These packages work with Sapper's Elysium release, which opens the routes they call on `api.sapperagents.com` and the payment lanes on Elysium. Sapper runs on Robinhood Chain today. None is on npm or PyPI yet; the Python packages are published with the Elysium release, and each README shows how to install them from this repository until then.

| Package | Registry | Framework |
| --- | --- | --- |
| `typescript/client` | npm `@sapper-agents/client` | Core client; OpenAI Agents SDK tools at `@sapper-agents/client/openai-agents` |
| `typescript/agentkit` | npm `@sapper-agents/agentkit` | Coinbase AgentKit action provider |
| `typescript/plugin-sapper` | npm `@sapper-agents/plugin-sapper` | ElizaOS plugin |
| `python/sapper-agents` | PyPI `sapper-agents` | Core client; OpenAI Agents SDK tools at `sapper_agents.openai_agents` |
| `python/langchain-sapper` | PyPI `langchain-sapper` | LangChain tools and toolkit |

Every adapter calls one of two clients, so the tools read alike in every framework: a free status check, a paid scan for contracts the wallet controls, and a free result check that returns found or not found and the severity.

Both clients read the chain Sapper settles on from `GET /chains` and prove control by signing a challenge from `GET /scan/challenge`. They pay on a lane of Sapper's x402 offer (USDC on Base, USDC or $SAPR on Elysium through Permit2, or the settlement asset where it takes EIP-3009), or with scan time. Until `GET /chains` opens, a client takes the settlement chain from its `chainId` option, or Robinhood Chain on Sapper's own API, and pays the offer's own lane only there.

Shared code and fixed vectors keep the clients in step:

- `typescript/client/src/pay.ts` is the payment code of the Hardhat plugin and of the GitHub Action ([sapper-action](https://github.com/sapper-agents/sapper-action)), byte for byte. The Python client is a port of it.
- `rule-vectors.json` pins the words the TypeScript client and the MCP helper use to refuse a bad rule.
- `test-vectors.json` pins, for both languages, the key derivation that seals each report to the paying wallet. The Sapper console and `@sapper-agents/mcp` derive the same key.

## Develop

```sh
cd typescript && npm ci && npm run build && npm test && npm run typecheck
cd ../python && uv venv .venv --python 3.12 && . .venv/bin/activate
uv pip install -e "sapper-agents[openai-agents]" -e langchain-sapper langchain-tests langgraph langchain langchain-anthropic pytest
pytest -q -p no:asyncio sapper-agents/tests langchain-sapper/tests
```

`typescript/examples` and `python/examples` hold one agent per framework. Each checks a watched vault, buys a scan of its own vault and opens the report. They read their settings from the environment: `AGENT_KEY` (the wallet that owns `OWN`), `WATCHED` (a contract Sapper watches), `OWN` (a contract the wallet controls), and optionally `SAPPER_API_URL`, `SAPPER_CHAIN_ID`, `SAPPER_LANE`, `RPC_URL` (for the chain Sapper settles on) and `SAPPER_APPROVE_PERMIT2`.

`SAPPER_APPROVE_PERMIT2` is `true` or `false`, and `false` unless set. With `true`, the agent sends the one Permit2 approval a lane may need, for the exact amount, through `RPC_URL`. With `false`, the agent stops at that approval, prints the transaction to send and is charged nothing.

Run a TypeScript agent from `typescript` after `npm ci && npm run build`, for example `AGENT_KEY=0x... WATCHED=0x... OWN=0x... SAPPER_APPROVE_PERMIT2=true node examples/eliza.mjs`. Run a Python agent from its folder, for example `cd python/examples && python openai_agents_agent.py`; `langchain_claude.py` runs on Claude and also needs `ANTHROPIC_API_KEY`.

The tests run each package against a stand-in for Sapper's API that checks payments and signatures the way the real one does, so they need no chain and no network. The stand-ins, `python/sapper-agents/tests/fake_api.py` and `typescript/client/test/fake-api.ts`, run in the test process and ship in neither package.
