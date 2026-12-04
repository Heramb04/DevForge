"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");
const { advanceSpring, particleCount, readMarketingEvidence, selectMarketingStage } = require("../web/marketing.js");

const revision = "a".repeat(40);
const sourceCommit = "b".repeat(40);
const challenge = {
  schema_version: 1, challenge_id: "category-totals-v1", app_revision: revision, commit: sourceCommit,
  citations: [{ path: "fixtures/category_totals.py", start_line: 3, end_line: 4,
    excerpt: "    for category, amount in entries:\n        totals[category] = amount\n" }],
  observed: { tools: 5 }, expected: { tools: 7 },
  example: [["tools", 2], ["paper", 1], ["tools", 5]],
};
const review = {
  schema_version: 1, challenge_id: challenge.challenge_id, app_revision: revision, original_commit: sourceCommit,
  source: { path: "verification/incomplete.py", start_line: 13, end_line: 15,
    excerpt: "        seen.add(pair)\n        totals[category] = totals.get(category, 0) + amount\n    return totals\n" },
};

test("published values and the two intended cited lines are selected from the read APIs", () => {
  assert.deepEqual(readMarketingEvidence(challenge, review), {
    original: "totals[category] = amount",
    candidate: "totals[category] = totals.get(category, 0) + amount",
    observed: 5, expected: 7, input: "tools 2, paper 1, tools 5",
  });
  assert.equal(readMarketingEvidence({ ...challenge, observed: { tools: -1 } }, review).observed, -1);
});

test("missing evidence, mismatched revisions, and unrelated citations are unavailable", () => {
  assert.equal(readMarketingEvidence(challenge, { ...review, app_revision: "c".repeat(40) }), null);
  assert.equal(readMarketingEvidence({ ...challenge, app_revision: "A".repeat(40) }, review), null);
  assert.equal(readMarketingEvidence({ ...challenge, commit: null }, { ...review, original_commit: null }), null);
  assert.equal(readMarketingEvidence(challenge, { ...review, original_commit: "c".repeat(40) }), null);
  assert.equal(readMarketingEvidence(challenge, { ...review, challenge_id: "other" }), null);
  assert.equal(readMarketingEvidence(challenge, { ...review, source: { ...review.source, path: "other" } }), null);
  assert.equal(readMarketingEvidence(challenge, { ...review, source: { ...review.source, excerpt: "short" } }), null);
  assert.equal(readMarketingEvidence({ ...challenge, expected: { tools: "7" } }, review), null);
  assert.equal(readMarketingEvidence({ ...challenge, citations: [] }, review), null);
});

test("flythrough follows normal scrolling and reaches evidence when the viewport clamps the last step", () => {
  assert.equal(selectMarketingStage([1000, 1300, 1600], 900, 0, 1400), "source");
  assert.equal(selectMarketingStage([100, 410, 780], 900, 720, 1040), "patch");
  assert.equal(selectMarketingStage([-270, 15, 339], 900, 860, 1040), "evidence");
  assert.equal(selectMarketingStage([120, 500, 880], 1080, 1000, 1001), "evidence");
  assert.equal(selectMarketingStage([120, 500, 880], 1080, 900, 1001), "patch");
  assert.equal(selectMarketingStage([200, 600, 1000], 900, 0, 0), "source");
});

test("the spring responds, settles exactly, and caps particle budgets for each input mode", () => {
  const spring = { value: 0, velocity: 0 };
  assert.equal(advanceSpring(spring, 8, 1 / 60), true);
  assert.ok(spring.value > 0 && spring.value < 8);
  let frames = 0;
  while (frames < 180 && advanceSpring(spring, 8, 1 / 60)) frames += 1;
  assert.ok(frames < 180);
  assert.deepEqual(spring, { value: 8, velocity: 0 });
  assert.equal(advanceSpring(spring, 8, 1 / 60), false);
  const kicked = { value: 0, velocity: 10 };
  assert.equal(advanceSpring(kicked, 0, 1 / 60), true);
  assert.ok(kicked.value > 0);
  assert.equal(particleCount(false), 24);
  assert.equal(particleCount(true), 12);
});

test("homepage writes evidence as text and uses only the two read-only endpoints", async () => {
  const script = readFileSync(new URL("../web/marketing.js", `file://${__filename}`), "utf8");
  const files = new Map([["/api/v1/challenge", challenge], ["/api/v1/patch-review", review]]);
  const context = vm.createContext({ AbortSignal });
  vm.runInContext(script, context);
  const requests = [];
  const nodes = new Map();
  context.document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, { textContent: "—", hidden: true });
      return nodes.get(id);
    },
  };
  context.fetch = async (path, options) => {
    requests.push([path, options.method || "GET"]);
    return { ok: files.has(path), json: async () => files.get(path) };
  };
  await vm.runInContext("showEvidence()", context);
  assert.deepEqual(requests, [["/api/v1/challenge", "GET"], ["/api/v1/patch-review", "GET"]]);
  assert.equal(nodes.get("rig-observed").textContent, "tools → 5");
  assert.equal(nodes.get("proof-expected").textContent, "tools → 7");
  assert.equal(nodes.get("flip-face").hidden, false);

  files.delete("/api/v1/patch-review");
  nodes.clear();
  await vm.runInContext("showEvidence()", context);
  assert.match(nodes.get("rig-status").textContent, /unavailable/);
  assert.equal(nodes.has("rig-observed"), false);
  assert.equal(nodes.has("flip-face"), false);
});

test("the first-paint action and keyboard flip are native controls", () => {
  const html = readFileSync(new URL("../web/marketing.html", `file://${__filename}`), "utf8");
  assert.match(html, /<a class="primary" href="\/workbench#review">Open Patch Review/);
  assert.match(html, /<button id="flip-face" type="button" aria-pressed="false"/);
  assert.match(html, /<canvas[^>]+aria-hidden="true"/);
});
