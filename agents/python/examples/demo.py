"""Shared by the example agents: settings from the environment and a readable transcript."""

import json
import os
import time

from sapper_agents import AccountSigner, SapperClient, SapperError, signer_from_key

NEEDED = {
    "AGENT_KEY": "the private key of the wallet that owns OWN",
    "WATCHED": "a contract Sapper watches",
    "OWN": "a contract the agent's wallet owns or administers",
}


def _needed(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"Set {name} to {NEEDED[name]}.")
    return value


API = os.environ.get("SAPPER_API_URL", "https://api.sapperagents.com")
# Unset means the chain Sapper settles on, where one-off scans run, read from the API when the agent starts.
CHAIN_ID = int(os.environ["SAPPER_CHAIN_ID"]) if os.environ.get("SAPPER_CHAIN_ID") else None
LANE = os.environ.get("SAPPER_LANE")
APPROVE = os.environ.get("SAPPER_APPROVE_PERMIT2") == "true"
RPC = os.environ.get("RPC_URL")
KEY = _needed("AGENT_KEY")
WATCHED = _needed("WATCHED")
OWN = _needed("OWN")


def connect() -> tuple[SapperClient, int, AccountSigner]:
    """The client, the chain one-off scans run on, and the agent's wallet, or one line on what is missing."""
    try:
        client = SapperClient(api_url=API, chain_id=CHAIN_ID, lane=LANE)
        chain_id = CHAIN_ID or client.home()["chain_id"]
    except SapperError as err:
        raise SystemExit(f"Sapper: {err}") from None
    try:
        wallet = signer_from_key(KEY, {chain_id: RPC} if RPC else None)
    except SapperError:
        raise SystemExit("AGENT_KEY is not a private key: it needs 64 hex characters, with or without 0x.") from None
    return client, chain_id, wallet


def reserve_rule(vault: str) -> dict:
    """The agent's own invariant for the vault it deployed: assets never fall below the 12 ETH reserve."""
    return {"id": "rule-1", "description": "Vault assets never fall below the 12 ETH reserve", "lhs": {"call": {"target": vault, "fn": "totalAssets() view returns (uint256)", "args": []}}, "op": ">=", "rhs": {"const": "12000000000000000000"}}


def _short(v):
    return f"{v[:6]}…{v[-4:]}" if isinstance(v, str) and v.startswith("0x") and len(v) == 42 else v


def title(text: str) -> None:
    print(f"\n\x1b[1m{text}\x1b[0m")


def call(tool: str, args: dict) -> None:
    shown = {k: (f"[{len(v)} rule]" if k == "rules" and v else _short(v)) for k, v in args.items()}
    print(f"\x1b[2m→\x1b[0m {tool} \x1b[2m{json.dumps(shown, ensure_ascii=False)}\x1b[0m")


def reply(out: str) -> dict:
    try:
        data = json.loads(out)
    except ValueError:
        data = {}
    print(f"\x1b[2m←\x1b[0m {data.get('summary', out)}")
    return data


def until(fn, done, every: float = 3, timeout: float = 1200):
    deadline = time.monotonic() + timeout
    while True:
        out = fn()
        if done(out):
            return out
        if time.monotonic() > deadline:
            raise SystemExit(f"No result within {timeout / 60:.0f} minutes. Follow the order later with the scan result tool.")
        time.sleep(every)


def report(r: dict) -> None:
    lines = len(r["reproduction"].splitlines())
    print(f"\x1b[2m■\x1b[0m Report opened on this machine with the agent's key: \x1b[1m{r['severity']}\x1b[0m · {r['title']} · {r['measurement']['reason']} · reproduction {lines} lines{' · patch drafted' if r.get('patch') else ''}")
