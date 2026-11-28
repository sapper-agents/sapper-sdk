"""Checks the descriptors and abi/<chain>.json against the contracts as sapper-contracts builds them.

    python3 check-abi.py 4663=<checkout at v1.0.0> 99901=<checkout at v2.0.0>

Each checkout is built with forge and holds its chain's deployment record: deployments/<chain>.json, with any
deployments/<chain>.<part>.json beside it. Every chain with an abi/<chain>.json needs one. Each descriptor's deployment
has to be a contract in its chain's record, every function the descriptor formats has to be in abi/<chain>.json under
that contract, and abi/<chain>.json has to list exactly the functions of each contract it names as that chain's build
has them.
"""

import json
import sys
from pathlib import Path

here = Path(__file__).resolve().parent


def split(params: str) -> list[str]:
    out, depth, cur = [], 0, ""
    for ch in params:
        if ch == "," and depth == 0:
            out.append(cur)
            cur = ""
            continue
        depth += (ch == "(") - (ch == ")")
        cur += ch
    return [p.strip() for p in [*out, cur] if p.strip()]


def closing(text: str, start: int) -> int:
    depth = 0
    for end in range(start, len(text)):
        depth += (text[end] == "(") - (text[end] == ")")
        if depth == 0:
            return end
    raise ValueError(f"unbalanced parentheses in {text!r}")


def canonical(param: str) -> str:
    """`(uint128 crit, uint128 high) t` is `(uint128,uint128)`; `address indexed to` is `address`."""
    if not param.startswith("("):
        return param.split()[0]
    end = closing(param, 0)
    rest = param[end + 1 :].split()
    dims = rest[0] if rest and rest[0].startswith("[") else ""
    return "(" + ",".join(canonical(p) for p in split(param[1:end])) + ")" + dims


def signature(text: str) -> str:
    """The signature of a format key or an abi/4663.json line: `name(type,type)`."""
    text = text.removeprefix("function ")
    start = text.index("(")
    end = closing(text, start)
    return f"{text[:start]}({','.join(canonical(p) for p in split(text[start + 1 : end]))})"


def formatted(param: dict) -> str:
    kind = param["type"]
    if kind.startswith("tuple"):
        kind = "(" + ", ".join(formatted(c) for c in param["components"]) + ")" + kind[len("tuple") :]
    return kind + (" indexed" if param.get("indexed") else "") + (f" {param['name']}" if param.get("name") else "")


def functions(abi: list[dict]) -> list[str]:
    """A built ABI's functions in the form abi/4663.json keeps them, as viem's formatAbi writes them."""
    lines = []
    for item in abi:
        if item["type"] != "function":
            continue
        mutability = item.get("stateMutability")
        outputs = item.get("outputs") or []
        lines.append(
            f"function {item['name']}({', '.join(formatted(p) for p in item['inputs'])})"
            + (f" {mutability}" if mutability and mutability != "nonpayable" else "")
            + (f" returns ({', '.join(formatted(p) for p in outputs)})" if outputs else "")
        )
    return sorted(lines)


def deployed(contracts: Path, chain: int) -> dict[str, str]:
    """The Sapper contracts in a checkout's record of the deployment on `chain`, by lowercase address."""
    record = contracts / "deployments" / f"{chain}.json"
    if not record.exists():
        sys.exit(f"{record} does not exist: the checkout for chain {chain} needs its deployment record")
    return {
        address.lower(): name
        for path in [record, *sorted(record.parent.glob(f"{chain}.*.json"))]
        for name, address in json.loads(path.read_text()).items()
        if name.startswith("Sapper") and isinstance(address, str)
    }


def main(builds: dict[int, Path]) -> int:
    kept = {chain: json.loads((here / "abi" / f"{chain}.json").read_text()) for chain in builds}
    names = {chain: deployed(contracts, chain) for chain, contracts in builds.items()}
    problems = 0

    def report(subject: str, found: list[str], ok: str) -> None:
        nonlocal problems
        problems += len(found)
        print(f"{subject}: {ok}" if not found else "\n".join(f"{subject}: {f}" for f in found), file=sys.stderr if found else sys.stdout)

    for chain, contracts in builds.items():
        for name, lines in kept[chain].items():
            artifact = contracts / "out" / f"{name}.sol" / f"{name}.json"
            if not artifact.exists():
                report(f"abi/{chain}.json {name}", [f"not in the build at {contracts}"], "")
                continue
            built = functions(json.loads(artifact.read_text())["abi"])
            found = [f"lacks `{line}`" for line in built if line not in lines] + [f"has `{line}`, which the build does not" for line in lines if line not in built]
            if not found and lines != built:
                found = ["is not in the order the build's functions sort in"]
            report(f"abi/{chain}.json {name}", found, f"matches the build's {len(built)} functions")

    for path in sorted((here / "registry" / "sapper").glob("*.json")):
        descriptor = json.loads(path.read_text())
        context = descriptor["context"].get("contract") or descriptor["context"]["eip712"]
        found, described, chains = [], [], set()
        for deployment in context["deployments"]:
            chain = deployment["chainId"]
            name = names.get(chain, {}).get(deployment["address"].lower())
            if chain not in builds:
                found.append(f"{deployment['address']} is on chain {chain}, which has no build to check against")
            elif name is None:
                found.append(f"{deployment['address']} on chain {chain} is not a contract in deployments/{chain}.json")
            elif name not in kept[chain]:
                found.append(f"{deployment['address']} is {name}, which abi/{chain}.json does not list")
            else:
                described.append(name)
                chains.add(chain)
                if "contract" in descriptor["context"]:
                    known = {signature(line) for line in kept[chain][name]}
                    found += [f"{signature(key)} is not a function of {name}" for key in descriptor["display"]["formats"] if signature(key) not in known]
        formats = len(descriptor["display"]["formats"])
        abis = ", ".join(f"abi/{chain}.json" for chain in sorted(chains))
        report(path.name, found, f"{', '.join(described)}, {formats} formats, each a function in {abis}" if "contract" in descriptor["context"] else f"domain contract {', '.join(described)}")

    return 1 if problems else 0


def builds(args: list[str]) -> dict[int, Path]:
    pairs = dict(arg.split("=", 1) for arg in args if "=" in arg)
    if len(pairs) != len(args) or not all(chain.isdigit() for chain in pairs):
        sys.exit(__doc__)
    given = {int(chain): Path(path) for chain, path in pairs.items()}
    missing = sorted({int(p.stem) for p in (here / "abi").glob("*.json")} - set(given))
    if missing:
        sys.exit(f"no build given for chain {', '.join(map(str, missing))}\n{__doc__}")
    return given


if __name__ == "__main__":
    sys.exit(main(builds(sys.argv[1:])))
