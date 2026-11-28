"""Checks the descriptors and abi/4663.json against the contracts as sapper-contracts builds them.

    python3 check-abi.py <sapper-contracts checkout at v1.0.0, built with forge>

Each descriptor's deployment has to be a contract in the checkout's deployments/4663.json, every function the
descriptor formats has to be in abi/4663.json under that contract, and abi/4663.json has to list exactly the functions
of each contract it names as the checkout's build has them.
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


def main(contracts: Path) -> int:
    deployed = json.loads((contracts / "deployments" / "4663.json").read_text())
    names = {address.lower(): name for name, address in deployed.items() if name.startswith("Sapper") and isinstance(address, str)}
    kept = json.loads((here / "abi" / "4663.json").read_text())
    problems = 0

    def report(subject: str, found: list[str], ok: str) -> None:
        nonlocal problems
        problems += len(found)
        print(f"{subject}: {ok}" if not found else "\n".join(f"{subject}: {f}" for f in found), file=sys.stderr if found else sys.stdout)

    for name, lines in kept.items():
        artifact = contracts / "out" / f"{name}.sol" / f"{name}.json"
        if not artifact.exists():
            report(f"abi/4663.json {name}", [f"not in the build at {contracts}"], "")
            continue
        built = functions(json.loads(artifact.read_text())["abi"])
        found = [f"lacks `{line}`" for line in built if line not in lines] + [f"has `{line}`, which the build does not" for line in lines if line not in built]
        if not found and lines != built:
            found = ["is not in the order the build's functions sort in"]
        report(f"abi/4663.json {name}", found, f"matches the build's {len(built)} functions")

    for path in sorted((here / "registry" / "sapper").glob("*.json")):
        descriptor = json.loads(path.read_text())
        context = descriptor["context"].get("contract") or descriptor["context"]["eip712"]
        found, described = [], []
        for deployment in context["deployments"]:
            name = names.get(deployment["address"].lower()) if deployment["chainId"] == 4663 else None
            if name is None:
                found.append(f"{deployment['address']} on chain {deployment['chainId']} is not a contract in deployments/4663.json")
            elif name not in kept:
                found.append(f"{deployment['address']} is {name}, which abi/4663.json does not list")
            else:
                described.append(name)
                if "contract" in descriptor["context"]:
                    known = {signature(line) for line in kept[name]}
                    found += [f"{signature(key)} is not a function of {name}" for key in descriptor["display"]["formats"] if signature(key) not in known]
        formats = len(descriptor["display"]["formats"])
        report(path.name, found, f"{', '.join(described)}, {formats} formats, each a function in abi/4663.json" if "contract" in descriptor["context"] else f"domain contract {', '.join(described)}")

    return 1 if problems else 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(Path(sys.argv[1])))
