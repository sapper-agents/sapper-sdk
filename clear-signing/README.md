# Clear signing for Sapper

ERC-7730 descriptors that let a wallet show Sapper transactions in plain words before you sign them: "Add to bounty
pot" with the amount and its token, in place of raw calldata.

**Availability.** The descriptors cover Sapper's deployments on Robinhood Chain (chain 4663) and Elysium (chain 99901).
They are not in the [Clear Signing registry](https://github.com/ethereum/clear-signing-erc7730-registry) yet, so no
wallet shows them today. Wallets that read the registry, Ledger Wallet among them, show them once the registry accepts
them. On Elysium a wallet also has to know the chain: the tool that turns descriptors into what a Ledger device reads
does not list chain 99901 yet, so a Ledger device cannot show the Elysium descriptors until it does.

## What is described

On Robinhood Chain, amounts are in USDG (6 decimals):

| File | Contract | Calls |
| --- | --- | --- |
| `calldata-SapperScope-robinhood.json` | SapperScope, the opt-in registry | `optIn`, `updateInvariants`, `updateDisclosure`, `optOut` |
| `calldata-SapperBountyPot-robinhood.json` | SapperBountyPot | `fund`, `fundWithPermit`, `withdraw`, `setTable`, `withdrawEarnings`, `settle`, `reclaimExpired` |
| `calldata-SapperSettlementGate-robinhood.json` | SapperSettlementGate | `dispute`, `resolve` |
| `calldata-SapperCheckerNet-robinhood.json` | SapperCheckerNet, where Checkers stake and vote on findings | `stake`, `requestUnstake`, `withdrawStake`, `commit`, `reveal`, `finalize` |
| `eip712-SapperScope-OptIn-robinhood.json` | SapperScope, domain `SapperScope` / `1` | `OptIn`, the signature a contract's owner gives so another account can register the contract |

On Elysium, bounty pots and jobs are in USDC (6 decimals). Checker stake, operator stake, claim bonds, boosts and fix
bonds are in $SAPR (18 decimals):

| File | Contract | Calls |
| --- | --- | --- |
| `calldata-SapperScope-elysium.json` | SapperScope | `optIn`, `updateInvariants`, `updateDisclosure`, `optOut`, which the contract's current owner can also send |
| `calldata-SapperBountyPot-elysium.json` | SapperBountyPot | `fund`, `fundWithPermit`, `withdraw`, `setTable`, `withdrawEarnings`, `settle`, `reclaimExpired` |
| `calldata-SapperSettlementGate-elysium.json` | SapperSettlementGate, which holds claim bonds | `postBond`, `cancelBond`, `releaseBond`, `withdrawBondCredit`, `collectSlashedBonds`, `dispute`, `resolve` |
| `calldata-SapperCheckerNet-elysium.json` | SapperCheckerNet, with replay votes and dispute votes | `stake`, `requestUnstake`, `withdrawStake`, `draw`, `drawVote`, `commit`, `reveal`, `finalize`, `commitVote`, `revealVote`, `finalizeVote` |
| `calldata-SapperOperators-elysium.json` | SapperOperators, for outside Breaker operators and the client's switch that opens a contract to them | `setOpen`, `register`, `addStake`, `claim`, `close`, `requestUnregister`, `cancelUnregister`, `unregister`, `collectSlashed` |
| `calldata-SapperBoost-elysium.json` | SapperBoost, $SAPR locked on a contract to raise its bounty | `boost`, `requestUnboost`, `cancelUnboost`, `withdraw`, `checkpoint`, `pay`, `release`, `collect`, `claimTokenRewards`, `collectRewards` |
| `calldata-SapperFixBond-elysium.json` | SapperFixBond, a client's $SAPR behind its promise to fix findings in time | `bond`, `add`, `requestExit`, `withdraw`, `claimTokenRewards` |
| `calldata-SapperJobs-elysium.json` | SapperJobs, the ERC-8183 escrow for hiring a scan | `createJob`, `setProvider` in both forms, `setBudget`, `fund`, `fundWithPermit`, `reject`, `claimRefund` |
| `eip712-SapperScope-OptIn-elysium.json` | SapperScope, domain `SapperScope` / `1` | `OptIn` |

The Elysium `OptIn` shows no network: the contract accepts the signature only for a contract on Elysium itself, so the
descriptor requires chain 99901 and a wallet refuses an `OptIn` that names any other chain.

The descriptors cover these contracts:

| Contract | Robinhood Chain (4663) | Elysium (99901) |
| --- | --- | --- |
| SapperScope | `0xf026480a540d7cB05Dad60f6d6b9925c37fa0023` | `0xf026480a540d7cB05Dad60f6d6b9925c37fa0023` |
| SapperBountyPot | `0x4F1B5280f5B20742f4bab3f4de6a66D89B1c7dDb` | `0x4F1B5280f5B20742f4bab3f4de6a66D89B1c7dDb` |
| SapperSettlementGate | `0xa370f7Ef57772ca1371C7646501028BAedc5e519` | `0xa370f7Ef57772ca1371C7646501028BAedc5e519` |
| SapperCheckerNet | `0x55457b1EC47755f1ACed7d6CC7c2FA90f173Ed1e` | `0x55457b1EC47755f1ACed7d6CC7c2FA90f173Ed1e` |
| SapperOperators | not deployed | `0xfe61746B08e95C268Ae60a30F7c8b25Ad3028b81` |
| SapperBoost | not deployed | `0xC8bFff911dC7a02828Ebe22493dBa2e938e90F89` |
| SapperFixBond | not deployed | `0xcfa143f55C71F5b2740C31A4dC03a61B5Fe92bB8` |
| SapperJobs | not deployed | `0x9A40d2CCd0B03Ed953513EC3C0229EA800A99523` |

The first four have the same address on both chains but not the same code, so each chain has its own descriptors.
USDC on Elysium is `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` and $SAPR is
`0xCf8d755428aD4000e3A173e0aa087c0df06e94B9`.

In these contracts, every function an outside account can call has a format. The rest are for the contract's owner
(settings and the ownership handover), its guardian (pausing claims), Sapper's keeper (claims and ratings), Sapper's
fix verifier, Sapper's provider and evaluator for jobs, or calls between these contracts, and access control keeps
everyone else from calling them. SapperValidationRegistry, which records ERC-8004 validations for agents, has no
descriptor yet on either chain, and neither has the ERC-8004 identity registry on Elysium, where an outside operator
registers the agent it stakes behind. A wallet shows their calls as raw data.

## What is not described

Sapper's clients also ask a wallet to sign messages that no descriptor here covers, so a wallet shows them in its
generic form:

- the scan payment authorization, an EIP-712 `TransferWithAuthorization` (EIP-3009) for USDG on Robinhood Chain or
  USDC on Base;
- on Elysium, the Permit2 approval of the payment token (a transaction to the token) and the payment itself, an EIP-712
  `PermitWitnessTransferFrom` signed for Permit2;
- the permit before `fundWithPermit`, an EIP-712 `Permit` (EIP-2612) for USDG on Robinhood Chain, or for USDC on
  Elysium before funding a bounty pot or a job;
- the token approval before a stake, a bond, a boost or a deposit without a permit, which a wallet shows as it shows
  any ERC-20 approval;
- the control proof, a plain-text message over Sapper's one-time challenge that proves the wallet controls the
  contract to scan;
- the disclosure-key message, a plain-text message whose signature derives the key that opens sealed reports. It
  authorizes no transaction.

`registry/sapper/` is laid out exactly as it goes into the registry. `testsv2/` holds at least one test case per
function in the registry's format, every one a transaction to the deployed contract on its chain; four are live
transactions on Robinhood Chain and one is live on Elysium. `abi/4663.json` and `abi/99901.json` list the functions
of each described contract as [sapper-contracts](https://github.com/sapper-agents/sapper-contracts) builds them: v1.0.0,
the release deployed on Robinhood Chain, and v2.0.0, the release deployed on Elysium. Both are verified on Sourcify.

## Check the descriptors

`prepare.sh` copies them into a checkout of the registry and runs the checks the registry's CI runs on a pull request,
with the tool versions that checkout pins: formatting, file names, both JSON schemas, the index, the linter against the
contracts verified on Sourcify, a test case for every function, and recommendations.

```sh
git clone https://github.com/ethereum/clear-signing-erc7730-registry.git /tmp/registry
./prepare.sh /tmp/registry
```

It needs Python 3.12, Node 22 and `jq`. The registry's linter goes in a virtualenv at `CS_VENV`, by default
`$TMPDIR/erc7730-venv` (`/tmp/erc7730-venv` when `TMPDIR` is unset), built with `PYTHON` (default `python3.12`) the
first time. Delete it to rebuild it after the registry changes its pins.

The linter warns "Missing display format" for every function a descriptor leaves out. Those warnings are expected:
each names one of the functions above that only Sapper's own accounts and contracts call, so no wallet needs to show
it to anyone else. The last step reports the Elysium descriptors as skipped by the Ledger converter, the network list
gap described above.

The registry's CI also renders every test case with its two test runners. `prepare.sh` runs them when
`SOURCIFY_RUNNER` is the built `dist/cli.js` of
[sourcifyeth/clear-signing-test-runner](https://github.com/sourcifyeth/clear-signing-test-runner) and `CS_TEST` is the
`cs-test` binary of [llbartekll/clear-signing](https://github.com/llbartekll/clear-signing), and prints one line for
each it skips, naming its variable and the commit the registry's CI builds it from. At the registry commit this
repository's CI checks against, those are `277965de` (v0.3.1) and `a50e349a`:

```sh
git clone https://github.com/sourcifyeth/clear-signing-test-runner.git /tmp/cs-runner
git -C /tmp/cs-runner checkout 277965de0599977e227f0d5e9e0e66e7690ea392
(cd /tmp/cs-runner && npm ci && npm run build)
git clone https://github.com/llbartekll/clear-signing.git /tmp/cs-rs
git -C /tmp/cs-rs checkout a50e349ac2cce2c2b4e3e84247edd5f62dd53846
cargo install --path /tmp/cs-rs/crates/cs-test --locked --root /tmp/cs-test
SOURCIFY_RUNNER=/tmp/cs-runner/dist/cli.js CS_TEST=/tmp/cs-test/bin/cs-test ./prepare.sh /tmp/registry
```

With both, `RENDERED=<file>` also writes every case, its status and how each runner renders it.

The two runners name chain 99901 differently: Sourcify's runner shows "Elysium", and the Rust runner, whose chain list
predates Elysium, shows "Chain 99901". A case with Elysium in a Network field fails one of them, so the Elysium tests
put contracts on Robinhood Chain and Base in those fields.

`check-abi.py` checks the descriptors against a build of each release: each descriptor's address is a contract of the
release deployed on its chain, every function it formats is in `abi/<chain>.json` under that contract, and each
`abi/<chain>.json` lists exactly the functions the build has. The v2.0.0 tag predates the record of its Elysium
deployment, so that record comes from the commit after it. The builds need Foundry v1.8.1.

```sh
git clone --branch v1.0.0 https://github.com/sapper-agents/sapper-contracts.git /tmp/sapper-contracts-v1
git clone --branch v2.0.0 https://github.com/sapper-agents/sapper-contracts.git /tmp/sapper-contracts-v2
git -C /tmp/sapper-contracts-v2 checkout e600595 -- deployments
for c in /tmp/sapper-contracts-v1 /tmp/sapper-contracts-v2; do
  (cd "$c" && forge soldeer install && forge build --skip test --skip script)
done
python3 check-abi.py 4663=/tmp/sapper-contracts-v1 99901=/tmp/sapper-contracts-v2
```

## License

MIT. See [LICENSE](LICENSE).
