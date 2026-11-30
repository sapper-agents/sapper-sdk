# Maintainers

This repository mirrors `integrations/` in Sapper's private monorepo, one folder per package, at the root. The API the
packages call lives in the monorepo, and the monorepo's own tests run the agent clients, the Hardhat plugin and the
operator kit against it end to end.

Last synced from monorepo commit `a092cbedc4a13ddfdff8726decb09cdaddfa164f`, and `metamask-snap/` on its own from
`7df1e2d0542314c57f3e753c4cba05cee23b1fba` for its 0.2.0. The `contracts` submodule is
[sapper-contracts](https://github.com/sapper-agents/sapper-contracts) at `e600595`: the code of its `v2.0.0` tag, the
release deployed on Elysium, with the record of that deployment (`deployments/99901*.json`) beside the record of v1.0.0
on Robinhood Chain (`deployments/4663.json`). These contracts are newer than `a092cbe`'s and match `7df1e2d`'s, so the
next sync takes `7df1e2d` or a later commit whose `contracts/` matches them.

## What maps where

| Here | Monorepo |
|---|---|
| `agents/`, `mcp/`, `hardhat/`, `operator/`, `metamask-snap/`, `clear-signing/` | the same folders under `integrations/` (not `github-action/` or `claude-plugin/`, which have their own repositories) |
| `hardhat/src/action/{config,disclosure,github,pay,render,sapper}.ts` | `integrations/github-action/src/`, the files of the same names, as published in [sapper-action](https://github.com/sapper-agents/sapper-action) |
| `operator/src/replay/` | not the monorepo's copy: [sapper-replay](https://github.com/sapper-agents/sapper-replay)'s `src/`, the files it vendors, at the commit `operator/test/runner.test.ts` names; `index.ts` is the kit's own |
| `contracts/` (submodule) | `contracts/` |
| `fixtures/src/Token.sol` | `services/fixtures/src/Token.sol` |
| `fixtures/src/Bugs.sol` | `services/fixtures/src/Bugs.sol`, only `Proxy`, `VaultV1` and `VaultV2` |
| `README.md`, `MAINTAINERS.md`, `LICENSE`, `.gitignore`, `.github/`, `scripts/`, `fixtures/foundry.toml`, `mcp/package-lock.json`, `clear-signing/README.md`, `clear-signing/LICENSE`, `metamask-snap/LICENSE` | kept here |

Not mirrored: `clear-signing/PR.md` (the registry pull request text) and `clear-signing/rehearse.sh`, which runs
Sapper's private descriptor generator.

## Differences from the monorepo copy

The code is the same. These are the only changes, and a sync has to keep them.

- **Paths.** The packages sit one level higher here, so paths that reach the repository root lose one `..`:
  `metamask-snap/scripts/sync-deployment.mjs`, `metamask-snap/test/home.unit.test.ts`, `metamask-snap/test/stack.ts`
  (which also reads `fixtures` for `services/fixtures`), `clear-signing/prepare.sh` and `operator/test/runner.test.ts`
  (`fixtures/out` for `services/fixtures/out`).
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
- **Comments that named private paths** say the same thing without them: both copies of `pay.ts` (byte for byte the
  sapper-action file, which CI checks), `agents/test-vectors.json`, `agents/typescript/client/test/fake-api.ts`,
  `agents/python/sapper-agents/tests/fake_api.py`, the error message in `agents/typescript/examples/demo.mjs` and the
  opening comment of `metamask-snap/src/hyperliquid.ts`, which names the fixture script's `SOURCES`.
- **Snap screenshot tooling** writes to `metamask-snap/screenshots/` (ignored) instead of the monorepo's docs folders.
- **Metadata.** `repository`, `homepage` and `bugs` in each `package.json`; `[project.urls]` in each `pyproject.toml`;
  `snap.manifest.json` carries the repository and the shasum `mm-snap build` writes for it.
- **READMEs.** Each npm package's README also shows how to build it from a clone, and the Python READMEs say the
  packages are not on PyPI yet and install them from a clone. `agents/README.md` describes the examples and tests
  without the monorepo's local stack, `operator/README.md` has its own Example and Tests sections, and the Snap's
  `scripts/readme.template.md` (from which `npm run build` writes its README) has its own install section. The Snap's
  notes on its generated files and tests are in [The MetaMask Snap](#the-metamask-snap) below, not in its npm README.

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

## The MetaMask Snap

### Generated files

`metamask-snap/src/deployment.ts`, and the chain's name in `snap.manifest.json`, `package.json` and `README.md`, come
from Sapper's deployment record in `contracts/deployments`, and `npm run build` writes them first. To check them without
writing, run `node scripts/sync-deployment.mjs --check` in `metamask-snap`: it prints one line saying they are up to
date, or exits with 1 and names the stale ones. `--help` lists the other options. Edit `scripts/readme.template.md`,
not `README.md`: npm shows the generated README, so links in the template are absolute.

### Tests

`npm test` builds the Snap, runs the unit tests and runs the Snap against a local chain with Sapper's contracts
deployed by their own scripts. It needs [Foundry](https://getfoundry.sh) v1.8.1, [Bun](https://bun.sh), and the
`contracts` submodule with its dependencies installed. `npm run test:robinhood` runs the same tests on a build for
Robinhood Chain, then rebuilds for the default home chain.

```sh
git submodule update --init                  # at the repository root
cd metamask-snap
(cd ../contracts && forge soldeer install)
npm ci && npm test && npm run test:robinhood
```

## Versions and tags

Versions are bumped here, in this repository, one package at a time, by semver. In 0.x a minor bump may break: the
agent packages take the client with `^`, so `^0.1.1` takes 0.1.x and not 0.2.0.

- Bump `version` in the package's `package.json`. The Snap also carries it in `snap.manifest.json`; `npm run build`
  then writes the manifest's new shasum. The Hardhat plugin's `VERSION` in `src/tasks/sapper.ts` must match, and a
  test holds it to `package.json`. The MCP server and the operator kit read theirs from `package.json`.
- A new client version that `@sapper-agents/agentkit` and `@sapper-agents/plugin-sapper` should require means raising
  their `@sapper-agents/client` range too. CI fails when a range leaves out the client in this repository.
- Each published version gets a git tag `<package>-v<version>`, where `<package>` is the npm name without the scope:
  `client-v0.1.1`, `hardhat-sapper-v0.2.1`.
- A prerelease (`0.2.0-rc.1`) is published with `--tag next`, so `latest` stays on a release. `scripts/publish.mjs`
  adds it for any version with a `-`.
