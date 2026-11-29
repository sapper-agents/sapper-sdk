import { styleText } from "node:util";
import { publicOnly, SEVERITIES, verdict, where, type FailOn, type Preflight } from "./action/render.js";
import { NeedsApproval, NotOpen, Refused, Sapper, Unreachable, type Auth, type Started } from "./action/sapper.js";

export type Io = { print: (line: string) => void; color?: boolean; fetch?: typeof fetch; intervalMs?: number; retryMs?: number };
/** `ci`: running in CI, where the max-price may be set in a workflow. `pullRequest`: the run checks a pull request. */
export type Options = { apiUrl: string; auth: Auth; failOn: FailOn; timeoutMinutes: number; agent?: string; ci?: boolean; pullRequest?: boolean };
export type Outcome = { failed: boolean; preflight?: Preflight; reason?: string };

type Style = Parameters<typeof styleText>[0];

const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const rulesText = (n: number) => (n === 0 ? "with no declared rules, so only value moved to an outside account counts" : `against your ${n === 1 ? "rule" : `${n} rules`}`);
const gate = (failOn: FailOn) => (failOn === "critical" ? "Critical" : `${failOn[0]!.toUpperCase()}${failOn.slice(1)} or higher`);

const notOffered = (origin: string) => `Sapper's API at ${origin} does not offer preflight checks, so nothing ran; https://sapperagents.com/status shows what runs today.`;

const TOKEN_HINT = " Check the secret passed as token: it must hold a CI token from the Sapper console that has not been revoked.";

// The action's messages name its own inputs and speak of pull requests. Here they are the plugin's options and
// settings, and a run from a terminal or another CI is a preflight check.
function local(text: string, opts: { ci?: boolean; pullRequest?: boolean }) {
  // When Sapper said why it refused the token, the action's own sentence about it would say it twice.
  const token = text.endsWith(TOKEN_HINT) && !text.startsWith("Sapper refused the CI token.") ? text.slice(0, -TOKEN_HINT.length) : text;
  const named = token
    .replace(/\bapi-url\b/g, "--api-url")
    .replace(/\brpc-url\b/g, "SAPPER_RPC_URL")
    .replace(/\bdisclosure-key\b/g, "disclosureKey")
    .replace("the secret passed as token", "SAPPER_CI_TOKEN")
    .replace(/\bthe action\b/g, "the plugin");
  const ran = opts.pullRequest ? named : named.replace(/\bpull request (checks?)\b/gi, "preflight $1").replace(" in the Sapper console under Pull requests", " in the Sapper console");
  return opts.ci ? ran : ran.replace(" set for this workflow", "");
}

// Refusals, connections that never reached Sapper and the action's own plain errors carry a message for the user.
// Anything else is a bug and is thrown.
function reason(err: unknown, opts: { ci?: boolean; pullRequest?: boolean }) {
  if (err instanceof Refused || err instanceof Unreachable || (err instanceof Error && err.constructor === Error)) return local(err.message, opts);
  throw err;
}

// Everything printed comes from the public summary: outcome, severity counts and the console link. CI
// logs of public repositories are public, so finding detail stays in the sealed report.
export async function preflight(body: { contracts: { name: string }[]; rules: unknown[]; context?: { repository?: string; sha?: string } }, opts: Options, io: Io): Promise<Outcome> {
  const paint = (style: Style, text: string) => (io.color ? styleText(style, text) : text);
  const say = (text = "") => io.print(text);
  const sapper = new Sapper(opts.apiUrl, io.fetch ?? fetch, opts.agent);

  say(paint("bold", "Sapper preflight"));
  say(`  ${paint("dim", "Contracts")}  ${body.contracts.map((c) => c.name).join(", ")}`);
  say(`  ${paint("dim", "Rules")}      ${body.rules.length || "none, so only value moved to an outside account counts"}`);
  say();

  let started: Started;
  try {
    started = await sapper.start(body, opts.auth);
  } catch (err) {
    // Nothing ran and nothing is wrong with the project, so the task passes.
    if (err instanceof NotOpen) {
      const why = notOffered(err.origin);
      say(`${paint(["yellow", "bold"], "Skipped.")} ${why}`);
      return { failed: false, reason: why };
    }
    if (err instanceof NeedsApproval) {
      const why = local(err.message, opts);
      say(`${paint(["yellow", "bold"], "Not started.")} ${why}`);
      say(`Send this transaction from the payer's wallet on chain ${err.approve.chainId}, then run the task again, or run it with --approve-permit-2:`);
      say(`  to    ${err.approve.to}`);
      say(`  data  ${err.approve.data}`);
      return { failed: true, reason: why };
    }
    const why = reason(err, opts);
    say(`${paint(["red", "bold"], "Not started.")} ${why}`);
    return { failed: true, reason: why };
  }
  say(`Started run ${started.id.slice(0, 8)}${started.paid ? `, paid ${started.paid}` : ", on your monthly compute budget"}.`);

  let raw: Preflight;
  try {
    raw = await sapper.wait(started.id, {
      timeoutMs: opts.timeoutMinutes * 60_000,
      intervalMs: io.intervalMs ?? 10_000,
      retryMs: io.retryMs,
      onChange: async (s) => {
        const p = publicOnly(s);
        if (p.status === "queued") say(`Queued on ${where(p)}.`);
        if (p.status === "scanning") say(`Attacking ${list(p.contracts)} ${rulesText(p.rules)}.`);
      },
    });
  } catch (err) {
    // Like a check that runs out of time: the run goes on, and its result is in the console, so nothing failed here.
    const why = `Lost contact while waiting for run ${started.id.slice(0, 8)}: ${reason(err, opts)} The check keeps running; its result appears ${opts.pullRequest ? "in the Sapper console under Pull requests" : "in the Sapper console"}.`;
    say(why);
    return { failed: false, reason: why };
  }

  const p = publicOnly(raw);
  const v = verdict(p, opts.failOn);
  say();
  if (p.status === "found") {
    say(paint(["bold", v.failed ? "red" : "yellow"], v.title));
    const width = Math.max(...SEVERITIES.map((s) => s.length));
    for (const s of SEVERITIES) say(`  ${s.padEnd(width)}  ${p.findings[s] ? paint("bold", String(p.findings[s])) : paint("dim", "0")}`);
    say();
    say("A staked Checker replayed each finding from scratch on a fresh fork.");
    say("The report is sealed to your disclosure key. Open it in the Sapper console:");
  } else if (p.status === "passed") {
    say(paint(["bold", "green"], v.title));
    say("No attack broke a rule or moved value to an outside account");
    say(`on ${where(p)}.`);
    say("A pass covers these contracts and rules on this fork; it does not replace an audit.");
  } else if (p.status === "advisory") {
    say(paint(["bold", "yellow"], v.title));
    say("The attack path Sapper found calls HyperCore, which a fork cannot copy, so nothing was confirmed.");
    say("The advisory is sealed to your disclosure key. Open it in the Sapper console:");
  } else {
    say(paint("bold", v.title));
    say("The check stopped before it reached a result, so nothing is confirmed either way.");
    say("Run it again, or check your compute budget in the console.");
  }
  if (p.report) say(`  ${paint("cyan", p.report)}`);
  if (v.failed) {
    say();
    say(paint("red", `This check fails on ${gate(opts.failOn)}.`));
  }
  return { failed: v.failed, preflight: p };
}
