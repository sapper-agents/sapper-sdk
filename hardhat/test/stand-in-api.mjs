// Stands in for Sapper's preflight API in the README's Quick start: a CI token run of RewardsVault that finds one
// Critical. Listens on 127.0.0.1:$PORT and logs each request to stderr.
import { createServer } from "node:http";

const ID = "6b848222-0000-4000-8000-000000000000";
const report = `https://sapperagents.com/dashboard#ci/${ID}`;
const run = { id: ID, chainId: 99901, chain: "Elysium", forkBlock: 11957014, contracts: ["RewardsVault"], rules: 2, report };
let polls = 0;

const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  process.stderr.write(`${req.method} ${path}\n`);
  if (path === "/status") return json(res, 200, { ok: true, components: [] });
  if (path === "/chains") return json(res, 200, { settlement: 99901, chains: [{ id: 99901, name: "Elysium", settlement: true }] });
  if (path === "/preflight" && req.method === "POST") {
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (!req.headers.authorization?.startsWith("Bearer sapper_ci_")) return json(res, 401, { error: "This CI token is not valid or was revoked." });
    if (body.contracts?.[0]?.name !== "RewardsVault" || body.rules?.length !== 2 || body.setup?.length !== 2) return json(res, 422, { error: "The stand-in expects the README's RewardsVault, its two setup calls and its two rules." });
    return json(res, 202, { ...run, status: "queued", poll: `/preflight/${ID}` });
  }
  if (path === `/preflight/${ID}`) {
    polls++;
    return json(res, 200, { ...run, status: polls === 1 ? "queued" : polls === 2 ? "scanning" : "found", findings: { Critical: polls > 2 ? 1 : 0, High: 0, Medium: 0, Low: 0 } });
  }
  json(res, 404, { error: "Not found." });
}).listen(Number(process.env.PORT), "127.0.0.1");
