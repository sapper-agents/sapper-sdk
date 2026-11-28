"""The registry's linter with --require-verified, for a deployment that is on no public chain.

    python -I rehearsal-lint.py <deployments> <contracts/out> <descriptor>...

The linter reads each listed contract's ABI from Sourcify. Here the contracts named in <deployments>/99901*.json are
answered from the compiled artifacts instead, so the linter's comparison of every descriptor with its ABI runs before
the contracts exist. Every other lookup still goes to Sourcify.
"""

import json
import sys
from pathlib import Path

from erc7730.common import client
from erc7730.lint.v2.lint import lint_all_and_print_errors
from erc7730.model.abi import ABI
from pydantic import TypeAdapter

deployments, out, *descriptors = sys.argv[1:]
contracts = {
    address.lower(): name
    for file in Path(deployments).glob("99901*.json")
    for name, address in json.loads(file.read_text()).items()
    if name.startswith("Sapper") and isinstance(address, str)
}
sourcify = client.get_contract_abis


def compiled(chain_id: int, address: str) -> list[ABI]:
    name = contracts.get(str(address).lower())
    if chain_id != 99901 or name is None:
        return sourcify(chain_id, address)
    artifact = json.loads((Path(out) / f"{name}.sol" / f"{name}.json").read_text())
    return TypeAdapter(list[ABI]).validate_json(json.dumps(artifact["abi"]))


client.get_contract_abis = compiled
sys.exit(0 if lint_all_and_print_errors([Path(d) for d in descriptors], require_verified=True) else 1)
