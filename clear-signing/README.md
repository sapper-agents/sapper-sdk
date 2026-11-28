# Clear signing for Sapper

ERC-7730 descriptors that let a wallet show Sapper transactions in plain words before you sign them: "Add to bounty
pot" with the USDG amount, in place of raw calldata.

**Availability.** The descriptors cover Sapper's deployment on Robinhood Chain (chain 4663). They are not in the
[Clear Signing registry](https://github.com/ethereum/clear-signing-erc7730-registry) yet, so no wallet shows them
today. Wallets that read the registry, Ledger Wallet among them, show them once the registry accepts them. Descriptors
for Elysium arrive with Sapper's Elysium deployment.

## What is described

| File | Contract | Calls |
| --- | --- | --- |
| `calldata-SapperScope-robinhood.json` | SapperScope, the opt-in registry | `optIn`, `updateInvariants`, `updateDisclosure`, `optOut` |
| `calldata-SapperBountyPot-robinhood.json` | SapperBountyPot | `fund`, `fundWithPermit`, `withdraw`, `setTable`, `withdrawEarnings`, `settle`, `reclaimExpired` |
| `calldata-SapperSettlementGate-robinhood.json` | SapperSettlementGate | `dispute`, `resolve` |
| `calldata-SapperCheckerNet-robinhood.json` | SapperCheckerNet, where Checkers stake and vote on findings | `stake`, `requestUnstake`, `withdrawStake`, `commit`, `reveal`, `finalize` |
| `eip712-SapperScope-OptIn-robinhood.json` | SapperScope, domain `SapperScope` / `1` | `OptIn`, the signature a contract's owner gives so another account can register the contract |

The descriptors cover these contracts, all on Robinhood Chain (chain ID 4663):

| Contract | Address |
| --- | --- |
| SapperScope | `0xf026480a540d7cB05Dad60f6d6b9925c37fa0023` |
| SapperBountyPot | `0x4F1B5280f5B20742f4bab3f4de6a66D89B1c7dDb` |
| SapperSettlementGate | `0xa370f7Ef57772ca1371C7646501028BAedc5e519` |
| SapperCheckerNet | `0x55457b1EC47755f1ACed7d6CC7c2FA90f173Ed1e` |

Amounts are in USDG (6 decimals). In these four contracts, every function an outside account can call has a format.
The rest are for the contract's owner (settings and the ownership handover), its guardian (pausing claims), Sapper's
keeper (claims and ratings) or calls between these contracts, and access control keeps everyone else from calling
them. SapperValidationRegistry,
which records ERC-8004 validations for agents, has no descriptor yet, so a wallet shows its `validationRequest` and
`validationResponse` calls as raw data.

## What is not described

Sapper's clients also ask a wallet to sign messages that no descriptor here covers, so a wallet shows them in its
generic form:

- the scan payment authorization, an EIP-712 `TransferWithAuthorization` (EIP-3009) for USDG on Robinhood Chain or
  USDC on Base;
- on Elysium, the Permit2 approval of the payment token (a transaction to the token) and the payment itself, an EIP-712
  `PermitWitnessTransferFrom` signed for Permit2;
- the permit before `fundWithPermit`, an EIP-712 `Permit` (EIP-2612) for USDG;
- the control proof, a plain-text message over Sapper's one-time challenge that proves the wallet controls the
  contract to scan;
- the disclosure-key message, a plain-text message whose signature derives the key that opens sealed reports. It
  authorizes no transaction.

`registry/sapper/` is laid out exactly as it goes into the registry. `testsv2/` holds at least one test case per
function in the registry's format; four of them are live transactions on Robinhood Chain. `abi/4663.json` lists the
functions of each described contract as [sapper-contracts](https://github.com/sapper-agents/sapper-contracts) v1.0.0
builds them, the release deployed and verified on Robinhood Chain. Later releases change some of these contracts for
Elysium.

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
it to anyone else.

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

`check-abi.py` checks the descriptors against a build of sapper-contracts v1.0.0: each descriptor's address is a
contract of that release on Robinhood Chain, every function it formats is in `abi/4663.json` under that contract, and
`abi/4663.json` lists exactly the functions the build has. The build needs Foundry v1.8.1.

```sh
git clone --branch v1.0.0 https://github.com/sapper-agents/sapper-contracts.git /tmp/sapper-contracts-v1
(cd /tmp/sapper-contracts-v1 && forge soldeer install && forge build --skip test --skip script)
python3 check-abi.py /tmp/sapper-contracts-v1
```

## License

MIT. See [LICENSE](LICENSE).
