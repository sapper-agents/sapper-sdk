import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleanRules, RulesError } from "../lib/rules.mjs";

const vectors = JSON.parse(readFileSync(new URL("../../agents/rule-vectors.json", import.meta.url), "utf8"));

test("rules are refused and sent in the same words and shape as @sapper-agents/client's cleanRules", () => {
  for (const { rules, said } of vectors.refused) assert.throws(() => cleanRules(rules), (err) => err instanceof RulesError && err.message === said);
  for (const { rules, sent } of vectors.accepted) assert.deepEqual(cleanRules(rules), sent);
  assert.equal(cleanRules(null), undefined);
  assert.equal(cleanRules([]), undefined);
});
