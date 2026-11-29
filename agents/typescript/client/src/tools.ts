import type { ContractStatus, ScanOrder, ScanResult } from "./client.js";
import { quiet, SapperError } from "./errors.js";

// One wording for every framework. A model reads these to decide what to call, so the control requirement is
// stated where the decision is made.
export const descriptions = {
  checkContractStatus:
    "Check a smart contract with Sapper before you interact with it. Returns public information only: whether Sapper watches the contract for exploitable changes, its bounty pot, how many findings were confirmed and settled, and when it was last scanned. Free, needs no wallet, and works for any contract address.",
  scanContract:
    "Buy a one-off Sapper scan of a contract this agent's wallet controls as owner, admin or default admin. Sapper attacks the contract on a private fork and seals each finding confirmed by a staked Checker's replay to this wallet's key. The wallet pays when the scan starts, at the price Sapper quotes and never above this client's limit; the answer names what was paid. If the payment needs a token approval first, the tool returns that transaction and charges nothing, unless the wallet's owner allowed the tool to send it. Only call this for contracts this wallet deployed or administers. For any other contract use the status check instead: Sapper refuses scans from wallets that do not control the target. Returns an order id to follow with the scan result tool.",
  getScanResult:
    "Follow a one-off Sapper scan by its order id. Returns its progress and, once done, whether a finding was confirmed and its severity. Finding details stay in the sealed report, which only the wallet that paid can open. Free.",
};

export const argDescriptions = {
  contract: "The contract address, 0x followed by 40 hex characters.",
  chainId: "Chain id of the contract. Defaults to the chain Sapper settles on. A chain Sapper does not cover is refused, with the chains it covers.",
  rules:
    "Optional invariants to test, for example that the vault's assets never fall below a floor. Leave out to test for any account draining value.",
  order: "The order id returned when the scan started.",
  scanTime: "Pay with the scan time this wallet's $SAPR has built up, instead of a transfer. Leave out to pay on Sapper's offer.",
};

export function statusText(s: ContractStatus) {
  const where = `${s.address} on ${s.chain}`;
  if (!s.watched) return `Sapper does not watch ${where}. Its owner has not opted it in, so it has no Sapper bounty pot or findings record.`;
  const lines = [`Sapper watches ${where}${s.watchedSince ? ` since block ${s.watchedSince}` : ""}${s.state === "paused" ? ". Its owner has paused scanning" : ""}.`];
  if (s.pot) lines.push(`Bounty pot: ${s.pot.available} available, ${s.pot.locked} locked, ${s.pot.paid} paid. Per confirmed finding: Critical ${s.pot.table.Critical}, High ${s.pot.table.High}, Medium ${s.pot.table.Medium}, Low ${s.pot.table.Low}.`);
  else lines.push("No bounty pot is funded.");
  lines.push(`Confirmed findings: ${s.findings.confirmed}, of which ${s.findings.settled} settled.`);
  lines.push(s.scanning ? "A scan is running now." : s.lastScanAt ? `Last scan finished ${s.lastScanAt}.` : "No scan has finished yet.");
  return lines.join(" ");
}

export function orderText(o: ScanOrder) {
  return `Scan started for ${o.target}. Paid ${o.paid}${o.paymentTx ? ` in ${o.paymentTx}` : ""}. Order ${o.order}. Follow it with the scan result tool; scans usually finish within minutes.`;
}

export function resultText(r: ScanResult) {
  if (!r.done) return `Order ${r.order}: ${r.stage}.`;
  if (r.advisory) return `Order ${r.order}: Sapper reported a ${r.severity ?? "rated"} advisory for ${r.target}. It runs through HyperCore, which a fork cannot reproduce, so no replay confirmed it. ${r.reportReady ? "The report is sealed to the buying wallet's key" : "The report is being sealed"}; only that wallet can open it.`;
  if (r.found) return `Order ${r.order}: Sapper confirmed a ${r.severity ?? "rated"} finding in ${r.target}. ${r.reportReady ? "The report is sealed to the buying wallet's key" : "The report is being sealed"}; only that wallet can open it.`;
  return `Order ${r.order}: ${r.stage} for ${r.target}. This does not prove the contract is free of bugs.`;
}

/** Turns any failure into one line a model can act on, starting "Sapper: ". It never throws and never quotes a URL. */
export function errorText(err: unknown) {
  const said = err instanceof SapperError ? err.message : `The request stopped on an unexpected error: ${quiet(err)}`;
  return `Sapper: ${said.replace(/^Sapper:\s*/, "")}`;
}

/** What a tool returns to the model: a plain summary plus the structured fields. Never carries finding detail. */
export const statusOutput = (s: ContractStatus) => ({ summary: statusText(s), ...s });
export const orderOutput = (o: ScanOrder) => ({ summary: orderText(o), ...o });
export const resultOutput = (r: ScanResult) => ({ summary: resultText(r), order: r.order, status: r.status, done: r.done, found: r.found, advisory: r.advisory, severity: r.severity, reportReady: r.reportReady, target: r.target, paymentTx: r.paymentTx });
