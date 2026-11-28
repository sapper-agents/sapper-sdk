# Clear signing for Sapper

ERC-7730 descriptors that let a wallet show Sapper transactions in plain words before you sign them: "Add to bounty
pot" with the USDG amount, in place of raw calldata.

**Availability.** The descriptors cover Sapper's contracts on Robinhood Chain (chain 4663). They are not in the
[Clear Signing registry](https://github.com/ethereum/clear-signing-erc7730-registry) yet, so no wallet shows them
today. Wallets that read the registry, Ledger Wallet among them, show them once the registry accepts them. Descriptors
for Elysium are written when Sapper's Elysium deployment exists.

## What is described

| File | Contract | Calls |
| --- | --- | --- |
| `calldata-SapperScope-robinhood.json` | SapperScope, the opt-in registry | `optIn`, `updateInvariants`, `updateDisclosure`, `optOut` |
| `calldata-SapperBountyPot-robinhood.json` | SapperBountyPot | `fund`, `fundWithPermit`, `withdraw`, `setTable`, `withdrawEarnings`, `settle`, `reclaimExpired` |
| `calldata-SapperSettlementGate-robinhood.json` | SapperSettlementGate | `dispute`, `resolve` |
| `calldata-SapperCheckerNet-robinhood.json` | SapperCheckerNet, where Checkers stake and vote on findings | `stake`, `requestUnstake`, `withdrawStake`, `commit`, `reveal`, `finalize` |
| `eip712-SapperScope-OptIn-robinhood.json` | SapperScope, domain `SapperScope` / `1` | `OptIn`, the signature a contract's owner gives so another account can register the contract |

Amounts are in USDG (6 decimals). In these four contracts, every function an outside account can call has a format.
The rest belong to Sapper's own service keys, to the admin, or to the contracts themselves, and access control keeps
everyone else from calling them. SapperValidationRegistry, which records ERC-8004 validations for agents, has no
descriptor yet, so a wallet shows its `validationRequest` and `validationResponse` calls as raw data.

`registry/sapper/` is laid out exactly as it goes into the registry. `testsv2/` holds at least one test case per
function in the registry's format; four of them are live transactions on Robinhood Chain. `abi/4663.json` is the
verified interface of each Robinhood Chain contract, which predates the current sources in
[sapper-contracts](https://github.com/sapper-agents/sapper-contracts).

## Check the descriptors

`prepare.sh` copies them into a checkout of the registry and runs the checks the registry's CI runs on a pull request,
with the tool versions that checkout pins: formatting, file names, both JSON schemas, the index, the linter against the
contracts verified on Sourcify, a test case for every function, and recommendations.

```sh
git clone https://github.com/ethereum/clear-signing-erc7730-registry.git /tmp/registry
./prepare.sh /tmp/registry
```

It needs Python 3.12, Node 22 and `jq`. Set `SOURCIFY_RUNNER` and `CS_TEST` to the registry's two test runners to
render every test case with both as well; the script's header says how.

## License

MIT. See [LICENSE](LICENSE).
