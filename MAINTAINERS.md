# Maintainers

This repository mirrors `integrations/` in Sapper's private monorepo, one folder per package, at the root. The API the
packages call lives in the monorepo, and the monorepo's own tests run the agent clients, the Hardhat plugin and the
operator kit against it end to end.

Last synced from monorepo commit `a092cbedc4a13ddfdff8726decb09cdaddfa164f`. The `contracts` submodule is
[sapper-contracts](https://github.com/sapper-agents/sapper-contracts) at the commit `git submodule status` shows, which
carries the same contracts as that monorepo commit.

## What maps where

| Here | Monorepo |
|---|---|
| `agents/`, `mcp/`, `hardhat/`, `operator/`, `metamask-snap/`, `clear-signing/` | the same folders under `integrations/` (not `github-action/` or `claude-plugin/`, which have their own repositories) |
| `hardhat/src/action/{config,disclosure,github,pay,render,sapper}.ts` | `integrations/github-action/src/`, the files of the same names, as published in [sapper-action](https://github.com/sapper-agents/sapper-action) |
| `operator/src/replay/` | not the monorepo's copy: [sapper-replay](https://github.com/sapper-agents/sapper-replay)'s `src/`, the files it vendors, at the commit `operator/test/runner.test.ts` names; `index.ts` is the kit's own |
| `contracts/` (submodule) | `contracts/` |
| `fixtures/src/Token.sol` | `services/fixtures/src/Token.sol` |
| `fixtures/src/Bugs.sol` | `services/fixtures/src/Bugs.sol`, only `Proxy`, `VaultV1` and `VaultV2` |
| `README.md`, `MAINTAINERS.md`, `LICENSE`, `.gitignore`, `.github/`, `fixtures/foundry.toml`, `mcp/package-lock.json`, `clear-signing/README.md`, `clear-signing/LICENSE`, `metamask-snap/LICENSE` | kept here |

Not mirrored: `clear-signing/PR.md` (the registry pull request text) and `clear-signing/rehearse.sh`, which runs
Sapper's private descriptor generator.

## Differences from the monorepo copy

The code is the same. These are the only changes, and a sync has to keep them.

- **Paths.** The packages sit one level higher here, so paths that reach the repository root lose one `..`:
  `metamask-snap/scripts/sync-deployment.mjs`, `metamask-snap/scripts/test-elysium.mjs`,
  `metamask-snap/test/home.unit.test.ts`, `metamask-snap/test/stack.ts` (which also reads `fixtures` for
  `services/fixtures`), `clear-signing/prepare.sh` and `operator/test/runner.test.ts` (`fixtures/out` for
  `services/fixtures/out`).
- **Hardhat imports.** `../../github-action/src/` is `./action/` in `hardhat/src`, `../action/` in `hardhat/src/tasks`
  and `../src/action/` in `hardhat/test`.
- **The operator kit's engine.** `operator/src/replay/` is sapper-replay's `src/`, comments included. The monorepo's
  copy keeps comments written for the services, and its `hypercore.ts` keeps the disclosure label helpers and the
  traced reads with `from` and `value` that the services use; the kit uses neither.
- **The operator kit's tests.** The monorepo's `runner.test.ts` also compares this engine and rubric with the services'
  own copies, line for line and result for result, and holds the fork gas limits and anvil release to the services'.
  That comparison needs the private code, so it stays there. Here each engine file is held to sapper-replay's git blob
  id, and the fork settings, rubric, root causes and dispute ballots to fixed values.
- **The operator kit's demo.** The monorepo's `example/local-demo.ts` runs on its local stack: its opening comment says
  to start the stack, and it signs with anvil's keys 12 and 13, which that stack registers and funds. This one signs
  with keys 8 and 9.
- **The contracts the kit knows.** `GATES` in `operator/src/chain.ts` and `ERRORS` in `operator/src/abi.ts` match the
  contracts each repository carries, and the kit's tests hold them to those. The monorepo's are the Elysium suite: it
  records the gate on 99901 and four more errors (`BelowMinStake`, `NoRenounce`, `NotEnoughGas`, `UnorderedTable`).
  The submodule here has neither until it moves to the sapper-contracts commit that records the Elysium deployment;
  then both lists match the monorepo's.
- **Comments that named private paths** say the same thing without them: both copies of `pay.ts` (byte for byte the
  sapper-action file, which CI checks), `agents/test-vectors.json`, `agents/typescript/client/test/fake-api.ts`,
  `agents/python/sapper-agents/tests/fake_api.py` and the error message in `agents/typescript/examples/demo.mjs`.
- **Snap screenshot tooling** writes to `metamask-snap/screenshots/` (ignored) instead of the monorepo's docs folder.
- **Metadata.** `repository`, `homepage` and `bugs` in each `package.json`; `[project.urls]` in each `pyproject.toml`;
  `snap.manifest.json` carries the repository and the shasum `mm-snap build` writes for it.
- **READMEs.** Each package's README has an Availability note. `agents/README.md` describes the examples and tests
  without the monorepo's local stack, `operator/README.md` has its own Example and Tests sections, and the Snap's
  `scripts/readme.template.md` (from which `npm run build` writes its README) has its own install and Tests sections.

## Syncing

```sh
git -C <monorepo> archive <commit> integrations | tar -x --strip-components=1 \
  --exclude='integrations/github-action' --exclude='integrations/claude-plugin' \
  --exclude='integrations/clear-signing/PR.md' --exclude='integrations/clear-signing/rehearse.sh' -C .
for f in config disclosure github pay render sapper; do
  git -C <monorepo> show <commit>:integrations/github-action/src/$f.ts > hardhat/src/action/$f.ts
done
git diff
```

The diff shows the monorepo's changes together with the differences above, undone. Keep the first with `git add -p`
and restore the second (`git checkout -p`). Restore `operator/src/replay/` whole (`git checkout -- operator/src/replay`)
and take engine changes from sapper-replay instead: copy its `src/` files over the ones here, then update the commit
and blob ids in `runner.test.ts` from `git ls-tree <commit> src/` there. Copy `pay.ts` from sapper-action rather than
from the monorepo, so the public paths in its comments stay. Then move the submodule to the sapper-contracts commit
that matches, run every package's tests (README, Tests) and update the commit named at the top of this file.

A fix made here goes into the same file under `integrations/` in the monorepo, so the next sync carries it back.
