"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const readWeb = (file) => readFileSync(join(__dirname, "../web", file), "utf8");
const template = readWeb("app-shell.html");
const navSource = readWeb("app-nav.js");
const workspaceSource = readWeb("workspace.js");

function shell(hash = "") {
  const nodes = new Map();
  const scrolled = [];
  const handlers = new Map();
  const location = { hash };
  const document = {
    activeElement: { id: "body" },
    getElementById: (id) => nodes.get(id) ?? null,
    querySelectorAll: () => links,
  };

  function node(id, parent = null) {
    const attributes = new Map();
    const value = {
      id, parent, hidden: false, value: "",
      contains(child) {
        for (let current = child; current; current = current.parent) {
          if (current === this) return true;
        }
        return false;
      },
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, attr) => attributes.set(name, attr),
      removeAttribute: (name) => attributes.delete(name),
      focus: () => { document.activeElement = value; },
      scrollIntoView: () => { scrolled.push(id); },
    };
    if (id) nodes.set(id, value);
    return value;
  }

  const skip = node("app-skip");
  const panels = ["overview", "review", "evidence"].map((id) => {
    const panel = node(id);
    const title = node("app-" + id + "-heading", panel);
    panel.setAttribute("aria-labelledby", title.id);
    return panel;
  });
  const links = panels.map(({ id }) => Object.assign(node(), { hash: "#" + id }));
  const context = vm.createContext({
    document, window: { location, addEventListener: (name, handler) => handlers.set(name, handler) },
  });
  vm.runInContext(navSource, context);

  return {
    document, node, scrolled,
    ready: () => vm.runInContext("appNavigation.reviewReady()", context),
    navigate(next) {
      location.hash = next;
      handlers.get("hashchange")();
    },
    assertDestination(id) {
      assert.deepEqual(panels.filter((panel) => !panel.hidden).map((panel) => panel.id), [id]);
      assert.deepEqual(links.filter((link) => link.getAttribute("aria-current") === "page")
        .map((link) => link.hash), ["#" + id]);
      assert.equal(skip.getAttribute("href"), "#app-" + id + "-heading");
    },
  };
}

test("the template has permanent destinations, a single slot, and native links", () => {
  assert.equal(template.split("<!-- PATCH_REVIEW -->").length, 2);
  assert.match(template, /<section id="review"[\s\S]*?<!-- PATCH_REVIEW -->\s*<\/section>/);
  for (const id of ["overview", "review", "evidence"]) {
    assert.match(template, new RegExp('<a data-app-link href="#' + id + '"'));
    assert.equal(template.split('id="' + id + '"').length, 2);
  }
  assert.match(template, /href="#review" aria-current="page"/);
});

test("deep links and bare workbench have one current, visible destination", () => {
  for (const [hash, destination] of [
    ["", "review"], ["#overview", "overview"], ["#review", "review"], ["#evidence", "evidence"],
    ["#app-evidence-heading", "evidence"], ["#%6fverview", "overview"], ["#%zz", "review"],
    ["#unknown", "review"],
  ]) {
    const app = shell(hash);
    app.assertDestination(destination);
    if (!hash) assert.equal(app.document.activeElement.id, "body");
  }
});

test("hash changes alone preserve the mounted draft through Back and Forward", () => {
  const app = shell("#review");
  const panel = app.node("patch-review", app.document.getElementById("review"));
  const draft = app.node("review-recommendation", panel);
  const totals = app.node("review-returned", panel);
  const citation = app.node("review-citation-picker", panel);
  draft.value = "Hold the candidate.";
  totals.value = "4";
  citation.value = "12";
  for (const id of ["evidence", "review", "evidence", "overview", "review"]) {
    app.navigate("#" + id);
    app.assertDestination(id);
    assert.equal(app.document.activeElement.id, id);
    assert.equal(app.document.getElementById("patch-review"), panel);
    assert.deepEqual([draft.value, totals.value, citation.value], ["Hold the candidate.", "4", "12"]);
  }
});

test("a direct candidate-line link resolves when its button becomes available", () => {
  const app = shell("#patch-line-12");
  app.assertDestination("review");
  app.node("patch-line-12", app.document.getElementById("review"));
  app.ready();
  assert.equal(app.document.activeElement.id, "patch-line-12");
  assert.deepEqual(app.scrolled, ["patch-line-12"]);
  app.ready();
  app.navigate("#review");
  app.navigate("#patch-line-12");
  assert.equal(app.document.activeElement.id, "patch-line-12");
});

test("late review completion leaves navigation and user-selected focus intact", () => {
  const background = shell("#patch-line-12");
  background.navigate("#evidence");
  background.node("patch-line-12", background.document.getElementById("review"));
  background.ready();
  background.assertDestination("evidence");
  assert.equal(background.document.activeElement.id, "evidence");
  assert.deepEqual(background.scrolled, ["evidence"]);

  const foreground = shell("#patch-line-12");
  const review = foreground.document.getElementById("review");
  const draft = foreground.node("review-recommendation", review);
  draft.focus();
  foreground.node("patch-line-12", review);
  foreground.ready();
  assert.equal(foreground.document.activeElement, draft);
  assert.deepEqual(foreground.scrolled, []);
});

test("workspace starts Review once with the challenge or null and signals when ready", async () => {
  const definitions = workspaceSource.replace(/\nloadChallenge\(\);\s*$/, "\n");
  assert.notEqual(definitions, workspaceSource);
  for (const available of [true, false]) {
    const challenge = { schema_version: 1 };
    const status = { hidden: false, textContent: "" };
    const calls = [];
    let resolveReview;
    const context = vm.createContext({
      document: { getElementById: () => status },
      AbortSignal,
      fetch: async () => ({ ok: available, json: async () => challenge }),
      startPatchReview: (value) => {
        calls.push(["review", value]);
        return new Promise((resolve) => { resolveReview = resolve; });
      },
      appNavigation: { reviewReady: () => calls.push(["ready"]) },
    });
    vm.runInContext(definitions + "\nrenderChallenge = () => {};", context);
    const done = vm.runInContext("loadChallenge()", context);
    await new Promise(setImmediate);
    assert.deepEqual(calls, [["review", available ? challenge : null]]);
    assert.equal(status.hidden, available);
    if (!available) assert.match(status.textContent, /unavailable/);
    resolveReview();
    await done;
    assert.deepEqual(calls.map(([name]) => name), ["review", "ready"]);
  }
});
