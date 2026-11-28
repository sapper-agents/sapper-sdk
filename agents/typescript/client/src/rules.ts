import { SapperError } from "./errors.js";

export type Severity = "Critical" | "High" | "Medium" | "Low";

type Operand = { call: { target: string; fn: string; args?: string[] } } | { const: string };
/** A property that must hold, checked on the fork before and after every attempt. */
export type Rule = { id: string; description: string; lhs: Operand; op: "==" | "!=" | ">=" | "<=" | ">" | "<"; rhs: Operand; severity?: Severity };

/**
 * The largest rules a scan takes, from the operator kit's rule schema. cleanRules applies them for every framework;
 * AgentKit's schema also shows them to the model, string lengths as patterns.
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

const OPS = ["==", "!=", ">=", "<=", ">", "<"];
const SEVERITIES = ["Critical", "High", "Medium", "Low"];
const FIELDS = ["id", "description", "lhs", "op", "rhs", "severity"];
const OPERAND = 'a call ({"call": {"target", "fn", "args"}}) nor a constant ({"const": "<integer>"})';

const refuse = (problem: string) => new SapperError("invalid_rules", `${problem} Nothing was signed.`);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fits = (re: RegExp, v: unknown): v is string => typeof v === "string" && re.test(v);
const described = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "a list" : typeof v === "object" ? "an object" : `a ${typeof v}`);
const sameKeys = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every((k) => k in v);

function operand(v: unknown, where: string): Operand {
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

function rule(v: unknown, n: number): Rule {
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
  return { id: v.id, description: v.description, lhs, op: v.op as Rule["op"], rhs, ...(severity ? { severity: severity as Severity } : {}) };
}

/**
 * The rules as Sapper's API takes them, or SapperError("invalid_rules") naming the first problem. Strict tool schemas
 * send null for left-out fields, so a null severity or args is dropped; null or an empty list means no rules.
 */
export function cleanRules(rules: unknown): Rule[] | undefined {
  if (rules === null || rules === undefined) return undefined;
  if (!Array.isArray(rules)) throw refuse(`rules is ${described(rules)}; pass a list of rules.`);
  if (rules.length > RULE_LIMITS.rules) throw refuse(`A scan tests at most ${RULE_LIMITS.rules} rules, and these are ${rules.length}.`);
  return rules.length ? rules.map((r, i) => rule(r, i + 1)) : undefined;
}
