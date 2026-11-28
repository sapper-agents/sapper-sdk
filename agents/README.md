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

Every adapter calls the same two clients, so the tools read alike in every framework: a free status check, a paid scan for contracts the wallet controls, and a free result check that returns found or not found and the severity. Both clients read the chain Sapper settles on from `GET /chains`, prove control by signing a challenge from `GET /scan/challenge`, and pay on a lane of Sapper's x402 offer (USDC on Base, USDC or $SAPR on Elysium through Permit2, or the settlement asset where it takes EIP-3009) or with scan time. Until `GET /chains` opens, a quote holds the offer's own lane to Robinhood Chain on Sapper's API, or to the `chainId` a client is given. The TypeScript client's payment code, `client/src/pay.ts`, is the same file as the Hardhat plugin's and comes from the GitHub Action ([sapper-action](https://github.com/sapper-agents/sapper-action)); the Python client is a port of it. The TypeScript client and the MCP helper refuse a bad rule in the same words; `rule-vectors.json` pins them. Reports are sealed to the paying wallet's key with the same derivation as the Sapper console and `@sapper-agents/mcp`; `test-vectors.json` pins it for both languages.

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

The tests run each package against a stand-in for Sapper's API that checks payments and signatures the way the real one does, so they need no chain and no network. For Python that stand-in is `python/sapper-agents/tests/fake_api.py`, which runs in the test process and is not part of the package. For TypeScript it is `typescript/client/test/fake-api.ts`, which runs in the test process the same way.
