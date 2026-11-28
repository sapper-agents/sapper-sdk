// The rules a one-off scan takes, checked before anything is signed. A port of @sapper-agents/client's cleanRules
// (agents/typescript/client/src/rules.ts): the same limits and the same messages, both tested against
// agents/rule-vectors.json.

export class RulesError extends Error {}

// The largest rules a scan takes, from the operator kit's rule schema.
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

const OPS = ["==", "!=", ">=", "<=", ">", "<"];
const SEVERITIES = ["Critical", "High", "Medium", "Low"];
const FIELDS = ["id", "description", "lhs", "op", "rhs", "severity"];
const OPERAND = 'a call ({"call": {"target", "fn", "args"}}) nor a constant ({"const": "<integer>"})';

const refuse = (problem) => new RulesError(`${problem} Nothing was signed.`);
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const fits = (re, v) => typeof v === "string" && re.test(v);
const described = (v) => (v === null ? "null" : Array.isArray(v) ? "a list" : typeof v === "object" ? "an object" : `a ${typeof v}`);
const sameKeys = (v, keys) => Object.keys(v).length === keys.length && keys.every((k) => k in v);

function operand(v, where) {
  const L = RULE_LIMITS;
  if (isObject(v) && sameKeys(v, ["const"])) {
    if (fits(L.value, v.const)) return { const: v.const };
    throw refuse(`${where}: const is an integer written as a decimal string, for example "12000000000000000000".`);
  }
  const call = isObject(v) && sameKeys(v, ["call"]) ? v.call : null;
  if (!isObject(call) || !("target" in call && "fn" in call) || Object.keys(call).some((k) => !["target", "fn", "args"].includes(k))) throw refuse(`${where} is neither ${OPERAND}.`);
  if (!fits(L.target, call.target)) throw refuse(`${where}: the call's target is not a contract address.`);
  if (!fits(L.fn, call.fn)) throw refuse(`${where}: fn is the view function to call, 10 to 256 characters, for example "totalAssets() view returns (uint256)".`);
  const args = call.args ?? [];
  if (!Array.isArray(args) || args.length > L.args || !args.every((a) => fits(L.arg, a))) throw refuse(`${where}: args is a list of at most ${L.args} strings of up to 256 characters.`);
  return { call: { target: call.target, fn: call.fn, args } };
}

function rule(v, n) {
  const where = `Rule ${n}`;
  if (!isObject(v)) throw refuse(`${where} is ${described(v)}. A rule has id, description, lhs, op, rhs and optionally severity.`);
  const extra = Object.keys(v).filter((k) => !FIELDS.includes(k));
  if (extra.length) throw refuse(`${where} has ${extra.join(", ")}, which a rule does not take.`);
  const missing = FIELDS.filter((k) => k !== "severity" && v[k] === undefined);
  if (missing.length) throw refuse(`${where} has no ${missing.join(", ")}.`);
  if (!fits(RULE_LIMITS.id, v.id)) throw refuse(`${where}: id is 2 to 64 lowercase letters, digits or hyphens, for example assets-floor.`);
  if (!fits(RULE_LIMITS.description, v.description)) throw refuse(`${where}: description is 4 to 240 characters.`);
  if (typeof v.op !== "string" || !OPS.includes(v.op)) throw refuse(`${where}: op is one of ${OPS.join(" ")}.`);
  const severity = v.severity ?? undefined;
  if (severity !== undefined && (typeof severity !== "string" || !SEVERITIES.includes(severity))) throw refuse(`${where}: severity is Critical, High, Medium or Low, or left out.`);
  const lhs = operand(v.lhs, `${where}, lhs`);
  const rhs = operand(v.rhs, `${where}, rhs`);
  return { id: v.id, description: v.description, lhs, op: v.op, rhs, ...(severity ? { severity } : {}) };
}

/**
 * The rules as Sapper's API takes them, or a RulesError naming the first problem. A null severity or args is dropped;
 * null or an empty list means no rules.
 */
export function cleanRules(rules) {
  if (rules === null || rules === undefined) return undefined;
  if (!Array.isArray(rules)) throw refuse(`rules is ${described(rules)}; pass a list of rules.`);
  if (rules.length > RULE_LIMITS.rules) throw refuse(`A scan tests at most ${RULE_LIMITS.rules} rules, and these are ${rules.length}.`);
  return rules.length ? rules.map((r, i) => rule(r, i + 1)) : undefined;
}
