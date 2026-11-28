#!/usr/bin/env bash
# Stages Sapper's descriptors into a checkout of ethereum/clear-signing-erc7730-registry and runs the checks the
# registry's CI runs on a pull request, with the tool versions that checkout pins.
#
#   ./prepare.sh <registry-checkout> [<descriptors>]
#
# <descriptors> is the folder to submit, registry/sapper beside this script unless given. Needs python 3.12+,
# node 22+ and jq. The erc7730 linter goes in a virtualenv at $CS_VENV (default $TMPDIR/erc7730-venv).
#
# SOURCIFY_RUNNER (the built dist/cli.js of sourcifyeth/clear-signing-test-runner) and CS_TEST (the cs-test binary
# of llbartekll/clear-signing) also render every test case with both of the registry's test runners. Both are
# required checks on a pull request. RENDERED=<file> then writes every case, its status and its rendering there.
#
# REHEARSAL_DEPLOYMENTS=<folder> is for a rehearsal against a deployment that is on no public chain: the linter then
# reads the ABIs of that folder's Elysium contracts from contracts/out, where it would ask Sourcify. A pull request
# needs every contract verified on Sourcify.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
registry=$(cd "${1:?usage: prepare.sh <registry-checkout> [<descriptors>]}" && pwd)
source=$(cd "${2:-$here/registry/sapper}" && pwd)
venv=${CS_VENV:-${TMPDIR:-/tmp}/erc7730-venv}
entity=registry/sapper

cd "$registry"
[ -f specs/erc7730-v2.schema.json ] || { echo "$registry is not a registry checkout" >&2; exit 1; }

if [ ! -x "$venv/bin/erc7730" ]; then
  "${PYTHON:-python3.12}" -m venv "$venv"
  "$venv/bin/pip" install -q -r .github/requirements.txt -r .github/requirements-schema.txt
fi
[ -d node_modules ] || npm ci --ignore-scripts --no-audit --no-fund >/dev/null

rm -rf "$entity" && cp -R "$source" "$entity"

echo "== format"
"$venv/bin/erc7730" format "$entity" >/dev/null
diff -r "$source" "$entity" >/dev/null || { echo "the registry's formatter changes these files; run the generator again" >&2; diff -rq "$source" "$entity" >&2; exit 1; }
echo "$(find "$entity" -name '*.json' | wc -l | tr -d ' ') files, unchanged by the registry's formatter"

echo "== file names"
bad=$(find "$entity" \( -type d -name testsv2 -prune \) -o \( -type f ! -name 'calldata-*.json' ! -name 'eip712-*.json' ! -name 'common-*.json' -print \))
[ -z "$bad" ] || { echo "unexpected files: $bad" >&2; exit 1; }
echo "$(find "$entity" -maxdepth 1 -name '*.json' | wc -l | tr -d ' ') descriptors, $(find "$entity/testsv2" -name '*.json' | wc -l | tr -d ' ') test files"

echo "== schemas"
for f in "$entity"/*.json; do
  [ "$(jq -r '."$schema"' "$f")" = "../../specs/erc7730-v2.schema.json" ] || { echo "$f: wrong \$schema" >&2; exit 1; }
done
"$venv/bin/check-jsonschema" --schemafile specs/erc7730-v2.schema.json "$entity"/*.json
"$venv/bin/check-jsonschema" --schemafile specs/erc7730-tests-v2.schema.json "$entity"/testsv2/*.json

echo "== index"
node tools/scripts/generate-index.js --validate

if [ -n "${REHEARSAL_DEPLOYMENTS:-}" ]; then
  echo "== lint (rehearsal: compiled ABIs stand in for Sourcify)"
  "$venv/bin/python" -I "$here/rehearsal-lint.py" "$REHEARSAL_DEPLOYMENTS" "$here/../contracts/out" "$entity"/calldata-*.json "$entity"/eip712-*.json
else
  echo "== lint (contracts must be verified on Sourcify)"
  "$venv/bin/erc7730" lint --require-verified "$entity"/calldata-*.json "$entity"/eip712-*.json
fi

echo "== a test case for every function"
changed=$(ls "$entity"/*.json "$entity"/testsv2/*.json | tr '\n' ' ')
affected=$(CHANGED_FILES="$changed" node .github/scripts/list-affected-descriptors.js)
[ "$(echo "$affected" | jq '.missing_tests | length')" = 0 ] || { echo "$affected" | jq .missing_tests >&2; exit 1; }
node .github/scripts/check-selector-coverage.js $(echo "$affected" | jq -r '.matrix[].descriptor')

echo "== recommendations"
recs=$(CHANGED_FILES="$changed" AFFECTED_DESCRIPTORS="$(echo "$affected" | jq -c .affected_descriptors)" node .github/scripts/check-recommended-fields.js)
echo "$recs" | jq -r '.items[] | "\(.file): \(.message)"'
echo "$(echo "$recs" | jq '.items | length') suggestion(s)"
[ "$(echo "$recs" | jq '.items | length')" = 0 ] || exit 1

# Not a registry check. The linter's converter writes the form a Ledger device reads: one entry per function and
# deployment. It skips a chain that is not in its network list, which means no device shows that chain yet.
echo "== device descriptors"
for f in "$entity"/calldata-*.json; do
  n=$(basename "$f" .json)
  out=$("$venv/bin/erc7730" calldata "$f" 2>&1) || true
  want=$(jq '(.display.formats | length) * (.context.contract.deployments | length)' "$f")
  got=$(echo "$out" | grep -c '"type": "calldata"' || true)
  if echo "$out" | grep -q 'is not known, skipping it'; then
    echo "$n: skipped, chain $(jq -r '.context.contract.deployments[0].chainId' "$f") is not in the converter's network list"
  elif [ "$got" = "$want" ]; then
    echo "$n: $got of $want"
  else
    echo "$n: $got of $want" >&2; echo "$out" | grep -A3 'error' >&2; exit 1
  fi
done

if [ -n "${SOURCIFY_RUNNER:-}" ] && [ -n "${CS_TEST:-}" ]; then
  echo "== test runners"
  out=$(mktemp -d)
  for t in "$entity"/testsv2/*.tests.json; do
    n=$(basename "$t" .tests.json)
    node "$SOURCIFY_RUNNER" "$registry/$t" --output "$out/ts__$n.json" >/dev/null
    "$CS_TEST" run "$registry/$t" --registry "$registry/registry" --output "$out/rs__$n.json" >/dev/null 2>&1
    for r in "$out/ts__$n.json" "$out/rs__$n.json"; do
      echo "$n $(jq -r .implementation "$r"): $(jq -r '[.cases[] | .status] | group_by(.) | map("\(length) \(.[0])") | join(", ")' "$r")"
      [ "$(jq '[.cases[] | select(.status != "pass")] | length' "$r")" = 0 ] || { jq -r '.cases[] | select(.status != "pass") | "  \(.description): \(.message)"' "$r" >&2; exit 1; }
    done
    jq -s --arg n "$n" '{ ($n): [range(0; .[0].cases | length) as $i | {
      case: .[0].cases[$i].description,
      status: { (.[0].implementation): .[0].cases[$i].status, (.[1].implementation): .[1].cases[$i].status },
      rendered: .[0].cases[$i].rendered,
      sameRendering: (.[0].cases[$i].rendered == .[1].cases[$i].rendered)
    }] }' "$out/ts__$n.json" "$out/rs__$n.json" > "$out/$n.json"
  done
  total=$(jq -s '[.[] | .[] | length] | add' "$out"/calldata-*.json "$out"/eip712-*.json)
  same=$(jq -s '[.[] | .[] | .[] | select(.sameRendering)] | length' "$out"/calldata-*.json "$out"/eip712-*.json)
  echo "$total cases, $same rendered identically by both"
  [ "$total" = "$same" ] || exit 1
  [ -z "${RENDERED:-}" ] || jq -s --indent 1 'add' "$out"/calldata-*.json "$out"/eip712-*.json > "$RENDERED"
  rm -rf "$out"
fi
