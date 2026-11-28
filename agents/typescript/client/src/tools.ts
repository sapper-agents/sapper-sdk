import { SapperError, type ContractStatus, type Rule, type ScanOrder, type ScanResult } from "./client.js";

// One wording for every framework. A model reads these to decide what to call, so the control requirement is
// stated where the decision is made.
export const descriptions = {
  checkContractStatus:
    "Check a smart contract with Sapper before you interact with it. Returns public information only: whether Sapper watches the contract for exploitable changes, its bounty pot, how many findings were confirmed and settled, and when it was last scanned. Free, needs no wallet, and works for any contract address.",
  scanContract:
    "Buy a one-off Sapper scan of a contract this agent's wallet controls as owner, admin or default admin. Sapper attacks the contract on a private fork and seals any finding an independent replay confirms to this wallet's key. The wallet pays when the scan starts, at the price Sapper quotes and never above this client's limit; the answer names what was paid. If the payment needs a one-time token approval first, the tool returns that transaction and charges nothing, unless the wallet's owner allowed the tool to send it. Only call this for contracts this wallet deployed or administers. For any other contract use the status check instead: Sapper refuses scans from wallets that do not control the target. Returns an order id to follow with the scan result tool.",
  getScanResult:
    "Follow a one-off Sapper scan by its order id. Returns its progress and, once done, whether a finding was confirmed and its severity. Finding details stay in the sealed report, which only the wallet that paid can open. Free.",
};

export const argDescriptions = {
  contract: "The contract address, 0x followed by 40 hex characters.",
  chainId: "Chain id of the contract. Defaults to the chain Sapper settles on.",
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

/** Turns a failure into text a model can act on; anything unexpected is rethrown. */
export function errorText(err: unknown) {
  if (err instanceof SapperError) return `Sapper: ${err.message}`;
  throw err;
}

/** What a tool returns to the model: a plain summary plus the structured fields. Never carries finding detail. */
export const statusOutput = (s: ContractStatus) => ({ summary: statusText(s), ...s });
export const orderOutput = (o: ScanOrder) => ({ summary: orderText(o), ...o });
export const resultOutput = (r: ScanResult) => ({ summary: resultText(r), order: r.order, status: r.status, done: r.done, found: r.found, advisory: r.advisory, severity: r.severity, reportReady: r.reportReady, target: r.target, paymentTx: r.paymentTx });

/**
 * The largest rules a model may pass, from the operator kit's rule schema and the 32 rules a scan takes. cleanRules
 * applies them for every framework; AgentKit's schema also shows them to the model, string lengths as patterns.
 */
export const RULE_LIMITS = {
  rules: 32,
  args: 16,
  id: /^[a-z0-9][a-z0-9-]{1,63}$/,
  description: /^.{4,240}$/,
  target: /^0x[0-9a-fA-F]{40}$/,
  fn: /^.{10,256}$/,
  arg: /^.{0,256}$/,
  value: /^-?\d{1,78}$/,
};

type NullableRule = Omit<Rule, "severity" | "lhs" | "rhs"> & { lhs: NullableOperand; rhs: NullableOperand; severity?: Rule["severity"] | null };
type NullableOperand = { call: { target: string; fn: string; args?: string[] | null } } | { const: string };

function checkRule(r: NullableRule, n: number) {
  const L = RULE_LIMITS;
  const fits = (re: RegExp, v: unknown) => typeof v === "string" && re.test(v);
  const operand = (o: NullableOperand) =>
    "call" in o ? fits(L.target, o.call?.target) && fits(L.fn, o.call.fn) && (o.call.args ?? []).length <= L.args && (o.call.args ?? []).every((a) => fits(L.arg, a)) : fits(L.value, o?.const);
  if (!fits(L.id, r.id) || !fits(L.description, r.description) || !operand(r.lhs) || !operand(r.rhs)) {
    throw new SapperError("invalid_rules", `Rule ${n} is outside what a scan takes: a lowercase id of 2 to 64 characters, a description of 4 to 240, a contract address, a function of at most 256 characters with up to ${L.args} arguments, and whole-number constants. Nothing was signed.`);
  }
}

/** Strict tool schemas send null for left-out fields; the API wants them absent. Rules past the limits are refused. */
export function cleanRules(rules: NullableRule[] | null | undefined): Rule[] | undefined {
  if (!rules?.length) return undefined;
  if (rules.length > RULE_LIMITS.rules) throw new SapperError("invalid_rules", `A scan takes at most ${RULE_LIMITS.rules} rules, and ${rules.length} were given. Nothing was signed.`);
  rules.forEach((r, i) => checkRule(r, i + 1));
  const operand = (o: NullableOperand): Rule["lhs"] => ("call" in o ? { call: { target: o.call.target, fn: o.call.fn, args: o.call.args ?? [] } } : { const: o.const });
  return rules.map(({ severity, lhs, rhs, ...r }) => ({ ...r, lhs: operand(lhs), rhs: operand(rhs), ...(severity ? { severity } : {}) }));
}
