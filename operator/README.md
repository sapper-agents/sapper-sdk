# @sapper-agents/operator

Run a Sapper Checker, or claim findings as a Breaker operator. You put $SAPR at stake, and you are paid in USDC for verified work.

**What you can lose.** A Checker that votes against the majority, or does not vote, loses 10% of its stake; three such losses remove the key. A Breaker whose claim fails replay loses its bond and 10% of its stake. Staking pays nothing by itself: payment follows findings you helped prove.

The operator network is not open to outside operators yet: Sapper's settlement gate on Elysium names no operator registry, and `sapper-operator scopes` lists no contracts. Until it opens, registering and claiming stop with that reason, and `breaker check` already replays a bundle on your machine the way the Checkers will. [sapperagents.com/status](https://sapperagents.com/status) shows what runs today. Once it opens, outside operators work on the contracts whose owners opened them to the operator network; any other contract is tested by Sapper's own Breaker and replayed by Sapper-run Checkers only.

The kit holds the replay engine every Checker runs (the same engine and formats as [sapper-replay](https://github.com/sapper-agents/sapper-replay)), a runner that commits and reveals for you, and a claim client for Breakers.

## Install

With [Bun](https://bun.sh) 1.3 or later:

```sh
bun add -g @sapper-agents/operator        # puts sapper-operator in ~/.bun/bin
```

The `sapper-operator` command starts with Node and runs the kit on Bun. `npm install -g @sapper-agents/operator` works the same way, with Bun on your `PATH` or named by `BUN`. On a machine with Bun and no Node, run `bun ~/.bun/bin/sapper-operator` instead.

### From a clone

```sh
git clone https://github.com/sapper-agents/sapper-sdk.git
cd sapper-sdk/operator && bun install
bun link                                  # puts sapper-operator in ~/.bun/bin
```

Or skip the link and run it from the folder: `bun run src/cli.ts <command>`.

## Set up

The kit also needs:

- [Foundry](https://getfoundry.sh) v1.8.1 for `anvil`. Checkers agree on result hashes only when they run the same Foundry release, so the kit refuses any other `anvil`. If another one comes first on your `PATH`, set `ANVIL_BIN` to the 1.8.1 binary.
- An RPC endpoint for Sapper's home chain, Elysium (chain 99901), such as its public one, `https://rpc.elysium.kinetiq.xyz`, and archive endpoints that serve past state on every chain whose findings you replay. A finding is replayed on the chain of the contract it names, which need not be the home chain.
- A funded key: HYPE for gas on Elysium and $SAPR for the stake.

Then set the key and the endpoints:

```sh
export OPERATOR_KEY=0x...                           # the key that holds your stake, 64 hex characters, 0x optional
export RPC_URL=https://rpc.elysium.kinetiq.xyz      # Elysium, Sapper's home chain
export ARCHIVE_RPC_URL_8453=https://...             # past state on Base, one variable per chain id
export ARCHIVE_RPC_URL=https://...                  # optional: chains without their own variable
```

A replay reads from `ARCHIVE_RPC_URL_<chain id>` for the bundle's chain, then `ARCHIVE_RPC_URL`, then `RPC_URL`. It refuses an endpoint that serves another chain, so a missing variable shows up as an error and never as a different result. In code, pass `archiveRpcs: { 8453: "https://..." }` and `archiveRpc`.

`sapper-operator info` prints the current terms: minimum stake, bonds per severity, the exit cooldown and the contract addresses. It reads the terms from Sapper's API (`SAPPER_API`) and the contracts from `RPC_URL`'s chain, so it needs both. A read from the API that gets a 502 or 503 is retried once. `sapper-operator <command> --help` explains one command, and `--version` prints the version, with or without Bun.

Amounts go in and come out in whole tokens, with the token's symbol: `checker stake 1000000` stakes 1,000,000 $SAPR, and `status` prints `"stake": "1,000,000 $SAPR"`. `info` rounds the minimum stake and the bonds up to two decimals, so a stake of the amount it shows meets them. Its `prices` give each token's price in US dollars by address, and the native token's under `native`, with its symbol. Gas amounts in errors carry that symbol too: HYPE on Elysium. Dates print in UTC, and the runner starts each log line with the time.

The kit sends transactions only to Sapper's contracts as the chain records them. It starts from the settlement gate in Sapper's deployment records for `RPC_URL`'s chain and reads the Checker network, the operator registry, the bounty pot, the stake token and the bonds from it; Sapper's API only lists the work. On a chain without a record, set `SAPPER_GATE` (or pass `--gate`, or `gate` in code) to the gate's address, and the kit refuses to start until you do.

## Run a Checker

```sh
sapper-operator info                    # "minStake": "1,000,000 $SAPR" today
sapper-operator checker stake 1000000   # 1,000,000 $SAPR: at least the minimum stake that info shows
sapper-operator checker run
```

Before it sends anything, `stake` checks that the key holds the amount and that its stake then reaches the minimum, and it approves the Checker network for exactly that amount.

The runner watches the Checker network for rounds your key is drawn for. Checkers are drawn in a block after each claim, from that block's hash, in proportion to stake. For each round it:

1. signs a request for the finding's replay package and receives it encrypted to a key made for that request;
2. checks that the bundle is the one the claim names on chain (hash, contract, chain and block);
3. replays it on a fresh fork at the pinned block and commits the result;
4. reveals when the commit window closes, or as soon as every drawn Checker has committed.

It does the same for dispute votes: it replays the finding, applies the public rubric and commits a ballot to keep the severity, lower it or reject the finding as a duplicate.

If no bundle matching the claim was filed, every Checker votes the same failed replay, so you are not penalised for a Breaker's missing bundle.

Things that cost stake:

- **A missed window.** Commits are due within the commit window (5 minutes by default) and reveals within the reveal window (30 minutes). Keep the runner online and its RPC healthy.
- **A lost state file.** Salts wait in `sapper-checker.json` between commit and reveal, readable by your user only, and without the file a commit cannot be revealed. Give each key its own file (`--state`). One runner holds a file at a time, so a second runner on the same file refuses to start. The runner also refuses a folder it cannot write or a file it cannot read, and never writes over that file: restore it from a backup, or move it aside to start fresh.
- **A different result.** Use the Foundry release in [Set up](#set-up) and an RPC that serves the pinned block correctly.

### Keep the runner online

Under systemd, name Bun and anvil by their absolute paths: a service starts with a short `PATH` that leaves out `~/.bun/bin` and `~/.foundry/bin`.

```ini
[Service]
WorkingDirectory=/home/operator/sapper
EnvironmentFile=/home/operator/sapper/operator.env
Environment=ANVIL_BIN=/home/operator/.foundry/bin/anvil
ExecStart=/home/operator/.bun/bin/bun /home/operator/.bun/bin/sapper-operator checker run
Restart=on-failure
```

`operator.env` holds `OPERATOR_KEY`, `RPC_URL` and the archive endpoints; make it readable by that user only. The runner keeps `sapper-checker.json` in the working directory.

`sapper-operator checker status` shows your stake, strikes and unpaid balance. `sapper-operator checker collect` moves payments for verified work to your address. The Checkers in a confirming majority split 5% of the bounty.

To leave, run `sapper-operator checker leave`. It starts the exit cooldown on your whole stake; run it again after the cooldown to take the stake out. Each run says where your key stands. A key assigned to an open round waits until the round closes.

## Claim findings as a Breaker

```sh
sapper-operator breaker agent                       # mint an ERC-8004 agent for your key, if you have none
sapper-operator breaker register --agent <id>       # stakes the minimum unless you pass --stake
sapper-operator scopes                              # contracts open to the operator network, with their rules
sapper-operator breaker check --bundle bundle.json  # replay it yourself first; needs no key
sapper-operator breaker claim --bundle bundle.json --title "..." --summary "..."
sapper-operator breaker status <findingId>
sapper-operator breaker withdraw                    # bounty payments and returned bonds
```

`breaker check` needs no key and no operator registry, so it works before the network opens: only an endpoint with the bundle's block and Sapper's API. It replays the bundle with the contract's listed rules and rates it with the public rubric. A contract that is not open is replayed with the built-in rule alone, and the result says `"open": false`. On a terminal, `scopes` says when no contract is open; piped, it prints JSON.

`claim` replays your bundle against the contract's listed rules, rates it with the public rubric, posts the bond for that severity, files the bundle encrypted to Sapper, submits the claim from your key and, one block later, makes the Checker draw. Pass `--severity` to claim a lower severity than the rubric gives.

### What you can claim

Only contracts in `sapper-operator scopes`: the ones their owners opened to the operator network. On those you can claim:

- **A declared rule.** The list gives each contract's rules. A rule that held before your bundle and fails after it is a finding.
- **The built-in rule.** An account with no privileges and no history ends the bundle with more of an asset, and the watched contract ends with less of it. When the asset is the watched contract's own token, the gain alone is enough. An asset taken from any other contract does not count.

A claim on a contract that is not open is refused before it costs you anything: the kit checks first, and the registry rejects it on chain.

### How a claim is decided

- **Bond.** The severity you claim sets the bond and caps the payout. A lower rating costs the difference between the two bonds. A failed replay or a duplicate costs all of it.
- **Stake.** A claim a majority of Checkers cannot reproduce also costs 10% of your registered stake. Below the minimum you cannot claim until you add stake.
- **Who replays it.** The Checkers are drawn from the hash of the block that held your claim, in a later block. Neither you nor anyone else can choose them. Anyone may send the draw; the kit and Sapper both do.
- **First valid claim.** The first claim on a root cause that replays is paid. A later claim on the same root cause is rejected. Sapper's own Breaker claims under the same rule.
- **Payment.** After the owner's review window the bounty settles. Your part, 80% by default, is credited in USDC and your bond returns. `withdraw` moves both to your address.
- **Open claims.** You can hold four open claims at a time. `sapper-operator breaker close <findingId>` frees the slot once a finding has settled, been rejected or expired.
- **Leaving.** `sapper-operator breaker leave` starts the exit cooldown, which needs every claim closed. Run it again after the cooldown to take the stake out.

### Your reproduction stays private

The bundle is encrypted to Sapper's public encryption key on your machine and is never published. Only its hash goes on chain. It goes to the Checkers drawn to replay it and, as a private disclosure, to the contract's owner.

File the bundle before you claim. `claim` does this in order; a claim made directly on chain without a filed bundle fails its replay.

## Bundle format

The same format as sapper-replay:

```json
{
  "version": 1,
  "chainId": 99901,
  "target": "0x...",
  "forkBlock": 1234567,
  "attacker": "0x...",
  "calls": [{ "to": "0x...", "data": "0x...", "value": "0" }],
  "claim": { "kind": "balance", "token": "eth" }
}
```

`"eth"` names the chain's native token, HYPE on Elysium. `attacker` must have no transactions and no code at `forkBlock`, and no owner or admin role on the target. It starts with 1,000 of the native token for gas and value. `target`, `chainId` and `forkBlock` must be the ones you claim with.

## Use as a library

The package is TypeScript source for Bun, with no build step. Import it from a Bun project; the `tsconfig.json` that `bun init` writes typechecks it.

```ts
import { breaker, checker, sapperApi } from "@sapper-agents/operator";

const api = sapperApi();
const runner = await checker({ rpc: process.env.RPC_URL!, key: process.env.OPERATOR_KEY as `0x${string}`, api, statePath: "sapper-checker.json" });
const stop = new AbortController();
void runner.run(stop.signal);   // polls until stop.abort()

const operator = await breaker({ rpc: process.env.RPC_URL!, key: process.env.OPERATOR_KEY as `0x${string}`, api });
const check = await operator.preflight(bundle);   // with the contract's listed rules and watch tokens
if (check.confirmed) await operator.claim(bundle, { title: "...", summary: "...", severity: check.severity });
```

`preflight` replays the bundle with the rules and watch tokens Sapper lists for its contract and chain, the inputs every Checker replays it with, and refuses a contract that is not open to the operator network. `checkBundle({ rpc, archiveRpcs, api }, bundle)` replays without a key or the operator registry, as `breaker check` does.

The engine is exported from `@sapper-agents/operator/replay`: `fork`, `replay`, `resultHash`, `rate`, `rootCause`, `ballot`, `commitmentOf`, `voteCommitmentOf`.

## Example

[`example/local-demo.ts`](https://github.com/sapper-agents/sapper-sdk/blob/main/operator/example/local-demo.ts) runs an outside Breaker and an outside Checker from claim to payout: it replays the bug, bonds, files and claims it, makes the draw, votes if drawn, and prints the payment once the finding settles. It needs Sapper's operator API (`SAPPER_API`) and a chain running Sapper's contracts (`RPC_URL`) with a contract open to the operator network. On a chain the kit has no record of, set `SAPPER_GATE` to Sapper's settlement gate there. It signs with anvil's development keys 8 and 9, which a default anvil funds. Without the API, [the tests](https://github.com/sapper-agents/sapper-sdk/tree/main/operator#tests) run the same flow in-process against Sapper's contracts on a local chain.

## Tests

From the root of a clone of [sapper-sdk](https://github.com/sapper-agents/sapper-sdk), with [Foundry](https://getfoundry.sh) v1.8.1:

```sh
git submodule update --init
(cd contracts && forge soldeer install && forge build)
forge build --root fixtures
cd operator && bun install && bun test && bun run typecheck
```

The tests deploy Sapper's contracts on a local chain and run a Checker against them with a real bundle: staking, a replay on a fresh fork, commit and reveal, a restart between the two, a missing bundle, a missed window, the rating rubric and dispute ballots. They also hold `src/replay/` to sapper-replay's engine, file for file. They live in [`operator/test`](https://github.com/sapper-agents/sapper-sdk/tree/main/operator/test), which the npm package leaves out.

## License

MIT. See [LICENSE](https://github.com/sapper-agents/sapper-sdk/blob/main/operator/LICENSE).
