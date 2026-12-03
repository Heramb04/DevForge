"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const reviewSource = readFileSync(join(__dirname, "../web/review.js"), "utf8");
const workspaceSource = readFileSync(join(__dirname, "../web/workspace.js"), "utf8");
const ui = vm.createContext({});
vm.runInContext(reviewSource, ui);
const item = {
  ...JSON.parse(readFileSync(join(__dirname, "../reviews/category-totals-review-v2.json"), "utf8")),
  schema_version: 1, item_id: "category-patch-review@2", rubric_id: "category-patch-review-rubric@2",
  challenge_id: "category-totals-v1", app_revision: "1".repeat(40), item_sha256: "2".repeat(64),
  rubric_sha256: "3".repeat(64), source: {commit: "4".repeat(40), start_line: 7, end_line: 15},
  fixture: {id: "incomplete", sha256:"5".repeat(64), spec_sha256:"6".repeat(64)},
};
ui.item = item;
const run = (source) => vm.runInContext(source, ui);
const record = () => run("reviewRecord(item, [4,8], {start_line:12,end_line:12}, [4,4,4,10])");

test("integer and citation checks separate structured criteria", () => {
  for (const raw of ["", " ", "4.0", "9007199254740992"]) {
    ui.raw = raw;
    assert.equal(run("reviewInteger(raw)"), null);
  }
  assert.equal(run('reviewInteger(" −2 ")'), -2);
  const result = run("reviewChecks(item, [3,8], {start_line:12,end_line:12}, [4,4,4,10])");
  assert.equal(result.prediction, false);
  assert.equal(result.citation, true);
  assert.equal(result.transfer, true);
  assert.equal(run("reviewChecks(item, [4,8], {start_line:11,end_line:11}, [4,4,4,10]).citation"), false);
});

test("fixture metadata requires the current revision and both exact digests", () => {
  const good = {
    schema_version: 1, app_revision: item.app_revision, challenge_id: item.challenge_id,
    fixture_id: "incomplete", fixture_sha256: item.fixture.sha256, spec_sha256: item.fixture.spec_sha256,
  };
  ui.reply = good;
  assert.equal(run("patchReplyMatches(item, reply)"), true);
  for (const key of ["app_revision", "fixture_id", "fixture_sha256", "spec_sha256"]) {
    ui.reply = {...good, [key]: "mismatch"};
    assert.equal(run("patchReplyMatches(item, reply)"), false);
    delete ui.reply[key];
    assert.equal(run("patchReplyMatches(item, reply)"), false);
  }
});

test("saved records contain only structured fields and re-check criteria", () => {
  const saved = record();
  assert.deepEqual(Object.keys(saved).sort(), [
    "app_revision","citation","criteria","item_id","item_sha256","prediction","rubric_id",
    "rubric_sha256","schema_version","source_revision","transfer",
  ]);
  ui.raw = JSON.stringify(saved);
  assert.equal(run("checkedReviewRecord(item, raw).criteria.prediction"), true);
  for (const corrupt of [
    {...saved, prose:"local draft"},
    {...saved, source_revision:"0".repeat(40)},
    {...saved, criteria:{...saved.criteria, citation:false}},
    {...saved, citation:{start_line:12,end_line:16}},
  ]) {
    ui.raw = JSON.stringify(corrupt);
    assert.equal(run("checkedReviewRecord(item, raw)"), null);
  }
});

test("both written fields opt out of browser spelling and form history", () => {
  const html = readFileSync(join(__dirname, "../web/index.html"), "utf8");
  for (const id of ["review-recommendation", "transfer-explanation"]) {
    const field = html.match(new RegExp(`<textarea\\b[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(field, id);
    assert.match(field[0], /\bspellcheck="false"/);
    assert.match(field[0], /\bautocomplete="off"/);
  }
});

function setupWorkbench(raw = null) {
  const key = "devforge.patch-review.practice.v2";
  const saved = new Map([["unrelated-preference", "keep"]]);
  if (raw !== null) saved.set(key, raw);
  const mutations = [];
  const elements = new Map();
  const reviewRequest = { item, denied: false };
  function object() {
    return {
      textContent: "", hidden: false, disabled: false, value: "baseline", dataset: { reviewUi: "2" },
      handlers: new Map(),
      children: [],
      append(...items) { this.children.push(...items); },
      addEventListener(name, handler) { this.handlers.set(name, handler); },
      replaceChildren(...children) { this.children = children; },
      setAttribute() {},
      removeAttribute() {},
    };
  }
  function node(id) {
    if (!elements.has(id)) elements.set(id, object());
    return elements.get(id);
  }
  const context = vm.createContext({
    item,
    document: { getElementById: node, createElement: object, createTextNode: (text) => text },
    AbortSignal,
    fetch: async () => {
      if (reviewRequest.denied) throw new Error("Network unavailable");
      return { ok: true, json: async () => reviewRequest.item };
    },
    localStorage: {
      getItem: (entry) => saved.get(entry) ?? null,
      setItem: (entry, value) => { mutations.push(["set", entry]); saved.set(entry, value); },
      removeItem: (entry) => { mutations.push(["delete", entry]); saved.delete(entry); },
    },
  });
  vm.runInContext(reviewSource, context);
  const definitions = workspaceSource.replace(/\nloadChallenge\(\);\s*$/, "\n");
  assert.notEqual(definitions, workspaceSource);
  vm.runInContext(definitions, context);
  return { key, saved, mutations, node, context, reviewRequest, run: (source) => vm.runInContext(source, context) };
}

test("a historical app revision is labeled without restoring answers and remains deletable", () => {
  const original = { ...record(), app_revision: "7".repeat(40) };
  const { key, saved, mutations, node, run } = setupWorkbench(JSON.stringify(original));
  run("reviewStorage().restore(item)");
  assert.match(node("saved-review").textContent, new RegExp(`Historical review from app revision ${original.app_revision}`));
  assert.doesNotMatch(node("saved-review").textContent, /prediction|transfer|line 12/);
  assert.deepEqual(mutations, []);
  assert.equal(node("save-review").disabled, true);
  assert.equal(node("delete-review").disabled, false);
  node("delete-review").handlers.get("click")();
  assert.equal(node("saved-review").textContent, "");
  assert.deepEqual(mutations, [["delete", key]]);
  assert.equal(saved.get("unrelated-preference"), "keep");
});

test("either runner invalidates both result areas and disables written saving", async () => {
  for (const trigger of ["general", "patch"]) {
    const { mutations, node, run, context } = setupWorkbench();
    context.harness = {};
    // Exercise real runner handlers and the storage guard with an already checked review.
    await run(`
      challenge = item;
      reviewMatches = () => true;
      wireWrittenReview = (data, storage) => {
        harness.storage = storage;
        harness.record = reviewRecord(data, [4,8], {start_line:12,end_line:12}, [4,4,4,10]);
        const complete = (completed) => storage.setRecord(completed ? harness.record : null);
        complete(true);
        return complete;
      };
      requestFixture = async () => ({ response: {ok: false}, needsReload: true });
      startPatchReview(item);
    `);
    assert.equal(node("save-review").disabled, false);
    if (trigger === "general") await run("runFixture({ preventDefault() {} })");
    else await node("run-patch").handlers.get("click")();
    for (const id of ["fixture", "run-fixture", "run-patch", "save-review"]) {
      assert.equal(node(id).disabled, true, `${trigger} disables ${id}`);
    }
    for (const id of ["case-table", "patch-case-table", "review-steps"]) {
      assert.equal(node(id).hidden, true, `${trigger} hides ${id}`);
    }
    assert.match(node("review-load").textContent, /Reload this page/);
    run("harness.storage.setRecord(harness.record)");
    assert.equal(node("save-review").disabled, true);
    assert.deepEqual(mutations, []);
  }
});

test("startup invalidates both panels only for two confirmed, different revisions", async () => {
  for (const [replyRevision, denied, isStale] of [
    ["9".repeat(40), false, true],
    ["9".repeat(39), false, false],
    [undefined, true, false],
  ]) {
    const { node, reviewRequest, run, mutations } = setupWorkbench();
    reviewRequest.item = { ...item, app_revision: replyRevision };
    reviewRequest.denied = denied;
    await run("startPatchReview(item)");
    assert.equal(node("run-fixture").disabled, isStale);
    assert.equal(node("fixture").disabled, isStale);
    assert.equal(node("case-table").hidden, isStale);
    if (isStale) {
      assert.equal(node("patch-case-table").hidden, true);
      assert.equal(node("save-review").disabled, true);
      assert.match(node("review-load").textContent, /revision changed. Reload/);
    } else {
      assert.match(node("review-load").textContent, /review is unavailable/);
    }
    assert.deepEqual(mutations, []);
  }
});

test("only a completed candidate verdict opens transfer and permits a new save", async () => {
  const { node, context, run, mutations } = setupWorkbench();
  const keptHtml = readFileSync(join(__dirname, "../web/index.html"), "utf8");
  assert.match(keptHtml, /<section\b[^>]*id="review-transfer"[^>]*\bhidden\b/);
  node("review-transfer").hidden = true;
  context.harness = {};
  run(`
    showPatchSource = (_, choose) => { harness.choose = choose; };
    caseRow = (row) => row;
    const storage = reviewStorage();
    const complete = wireWrittenReview(item, storage);
    wirePatchRun(item, () => { harness.invalidated = true; }, complete);
    requestFixture = async () => harness.reply;
  `);
  context.harness.choose(12);
  node("review-returned").value = "4";
  node("review-required").value = "8";
  node("review-recommendation").value = "Hold the patch";
  const event = { preventDefault() {} };
  node("prediction-form").handlers.get("submit")(event);
  for (const [index, value] of [4, 4, 4, 10].entries()) node(`transfer-${index + 1}`).value = String(value);
  node("transfer-explanation").value = "Two matching pairs can represent different transactions.";
  node("transfer-form").handlers.get("submit")(event);
  assert.equal(node("save-review").disabled, true);

  const verified = {
    schema_version: 1, app_revision: item.app_revision, challenge_id: item.challenge_id,
    fixture_id: item.fixture.id, fixture_sha256: item.fixture.sha256, spec_sha256: item.fixture.spec_sha256,
  };
  const click = node("run-patch").handlers.get("click");
  const replies = [
    { response: { ok: false }, code: "busy" },
    ...["timeout", "infrastructure_error"].map(outcome =>
      ({ response: { ok: true }, data: { ...verified, outcome, cases: [] } })),
  ];
  for (const reply of replies) {
    context.harness.reply = reply;
    await click();
    assert.equal(node("review-transfer").hidden, true);
    assert.equal(node("save-review").disabled, true);
  }
  context.harness.reply = {
    response: { ok: true },
    data: { ...verified, outcome: "fail", cases: [
      { id: "published", outcome: "pass" }, { id: "repeated-pair", outcome: "fail" },
    ] },
  };
  await click();
  assert.equal(node("review-transfer").hidden, false);
  assert.equal(node("save-review").disabled, true);
  node("transfer-form").handlers.get("submit")(event);
  assert.equal(node("save-review").disabled, false);
  node("transfer-form").handlers.get("input")();
  assert.equal(node("save-review").disabled, true);
  node("transfer-form").handlers.get("submit")(event);
  assert.equal(node("save-review").disabled, false);

  context.harness.reply = replies[0];
  await click();
  assert.equal(node("review-transfer").hidden, true);
  assert.equal(node("save-review").disabled, true);
  assert.deepEqual(mutations, []);
});
