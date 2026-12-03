"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const workspace = readFileSync(join(__dirname, "../web/workspace.js"), "utf8");
const script = workspace.replace(/\nloadChallenge\(\);\s*$/, "\n");
assert.notEqual(script, workspace);

function setup(nodes = {}) {
  const requests = [];
  const writes = [];
  const state = { raw: null, denied: false, reads: 0, rendered: null };
  const context = vm.createContext({
    document: { getElementById: (id) => nodes[id] ?? null },
    AbortSignal,
    fetch: async (path) => {
      requests.push(path);
      return { ok: true, json: async () => ({ schema_version: 1 }) };
    },
    state,
    localStorage: {
      getItem() {
        state.reads += 1;
        if (state.denied) throw new Error("Storage denied");
        return state.raw;
      },
      setItem(key, value) {
        writes.push(["set", key]);
        state.raw = value;
      },
      removeItem(key) {
        writes.push(["delete", key]);
        state.raw = null;
      },
    },
  });
  const run = (code) => vm.runInContext(code, context);
  run(script);
  // Isolate boot order here. The Chromium smoke check uses the real fixture form.
  run("renderChallenge = (data) => { state.rendered = data; };");
  return { context, run, requests, writes, state };
}

function button() {
  return {
    disabled: true,
    addEventListener(event, listener) { this[event] = listener; },
  };
}

const item = {
  ...JSON.parse(readFileSync(join(__dirname, "../comprehension/category-order-transfer-v1.json"), "utf8")),
  app_revision: "1".repeat(40),
  item_sha256: "2".repeat(64),
  rubric_sha256: "3".repeat(64),
};

function storageSetup() {
  const save = button();
  const remove = button();
  const status = { textContent: "" };
  const harness = setup({
    "practice-save": save, "practice-delete": remove, "practice-storage-status": status,
  });
  harness.context.item = item;
  const makeRecord = (third) => {
    harness.context.third = third;
    return harness.run('JSON.stringify(practiceRecord(item, {prediction: [-1, 4, third], rule: "B"}))');
  };
  harness.state.raw = makeRecord(3);
  const storage = harness.run("wirePracticeStorage()");
  return { ...harness, save, remove, status, storage, makeRecord };
}

test("fixture boot proceeds with older HTML and incomplete or unsupported practice markup", async () => {
  for (const practice of [
    undefined,
    { dataset: { practiceUi: "1" }, contains: () => true },
    { dataset: { practiceUi: "2" }, contains: () => true },
  ]) {
    const challengeStatus = {};
    const practiceStatus = { localName: "p" };
    const { run, requests, state } = setup({
      "challenge-status": challengeStatus,
      "practice-status": practiceStatus,
      practice,
    });
    await run("loadChallenge()");
    assert.equal(state.rendered.schema_version, 1);
    assert.equal(challengeStatus.hidden, true);
    assert.deepEqual(requests, ["/api/v1/challenge"]);
    assert.equal(state.reads, 0);
    if (practice) assert.match(practiceStatus.textContent, /Reload this page/);
  }
});

test("restore recomputes the replacement record read after the exercise loads", () => {
  const { state, storage, status, makeRecord, writes } = storageSetup();
  state.raw = makeRecord(8);
  const restored = storage.restore(item);
  assert.equal(restored.prediction[2], 8);
  assert.equal(restored.judgments.prediction, "not_met");
  assert.equal(restored.judgments.rule, "met");
  assert.match(status.textContent, /Saved practice loaded/);
  assert.equal(state.reads, 2);
  assert.deepEqual(writes, []);
});

test("restore handles deletion and denied reads without displaying a captured record", () => {
  for (const denied of [false, true]) {
    const { state, storage, save, remove, status, writes } = storageSetup();
    assert.equal(remove.disabled, false);
    if (denied) state.denied = true;
    else state.raw = null;
    assert.equal(storage.restore(item), null);
    assert.equal(save.disabled, true);
    assert.equal(remove.disabled, true);
    assert.equal(status.textContent, denied ? "Browser storage is unavailable." : "");
    assert.deepEqual(writes, []);
  }
});

test("restore preserves a stale-tab guard already raised by explicit Delete", () => {
  const { state, storage, remove, status, makeRecord, writes } = storageSetup();
  const replacement = makeRecord(8);
  state.raw = replacement;
  remove.click();
  assert.equal(storage.restore(item), null);
  assert.equal(remove.disabled, true);
  assert.equal(state.raw, replacement);
  assert.match(status.textContent, /Reload before saving or deleting/);
  assert.deepEqual(writes, []);
});
