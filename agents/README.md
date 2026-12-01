# Sapper for agent frameworks

Packages that let agents check a contract with Sapper before they touch it, and buy one-off scans of contracts their own wallet controls.

The TypeScript packages install from npm. The Python packages install directly from this public repository at the pinned commit below. They are not on PyPI yet.

| Package | Distribution | Framework |
| --- | --- | --- |
| `typescript/client` | npm `@sapper-agents/client` | Core client; OpenAI Agents SDK tools at `@sapper-agents/client/openai-agents` |
| `typescript/agentkit` | npm `@sapper-agents/agentkit` | Coinbase AgentKit action provider |
| `typescript/plugin-sapper` | npm `@sapper-agents/plugin-sapper` | ElizaOS plugin |
| `python/sapper-agents` | GitHub source `sapper-agents` | Core client; OpenAI Agents SDK tools at `sapper_agents.openai_agents` |
| `python/langchain-sapper` | GitHub source `langchain-sapper` | LangChain tools and toolkit |

With Python 3.10 or later and Git installed, install both Python packages in one command:

```sh
python -m pip install \
  "sapper-agents[openai-agents] @ git+https://github.com/sapper-agents/sapper-sdk.git@c957c6011cdd7f1d436b7bf383f1340cda70f9bc#subdirectory=agents/python/sapper-agents" \
  "langchain-sapper @ git+https://github.com/sapper-agents/sapper-sdk.git@c957c6011cdd7f1d436b7bf383f1340cda70f9bc#subdirectory=agents/python/langchain-sapper"
```

This installs version 0.1.0 of each package from the checked commit. Install both together so LangChain's client dependency resolves from GitHub too. Omit `[openai-agents]` if you do not need the OpenAI adapter.

Every adapter calls one of two clients, so the tools read alike in every framework: a free status check, a paid scan for contracts the wallet controls, and a free result check that returns found or not found and the severity.

Both clients read the chain Sapper settles on from `GET /chains` and prove control by signing a challenge from `GET /scan/challenge`. They pay on a lane of Sapper's x402 offer, or with scan time. Sapper offers two lanes today, USDC and $SAPR on Elysium, both through Permit2; the clients also pay USDC on Base, or the settlement asset by EIP-3009, when the offer includes them.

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
