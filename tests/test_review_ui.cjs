"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const ui = vm.createContext({});
vm.runInContext(readFileSync(join(__dirname, "../web/review.js"), "utf8"), ui);
const item = {
  schema_version: 1, item_id: "category-patch-review@2", rubric_id: "category-patch-review-rubric@2",
  challenge_id: "category-totals-v1", app_revision: "1".repeat(40), item_sha256: "2".repeat(64),
  rubric_sha256: "3".repeat(64), source: {commit: "4".repeat(40), start_line: 7, end_line: 15},
  fixture: {id: "incomplete", sha256:"5".repeat(64), spec_sha256:"6".repeat(64)},
  rubric: {prediction:[4,8], citation_line:12, transfer:[4,4,4,10]},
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
