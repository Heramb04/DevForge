"use strict";

const element = (id) => document.getElementById(id);
const fixtureNames = { baseline: "Baseline", incomplete: "Incomplete", reference: "Reference" };
const caseNames = { published: "Published example", "repeated-pair": "Held-back case" };
const outcomeIcons = { pass: "✓", fail: "×", timeout: "◷", error: "!" };
const staleRevisionNotice = "The workbench revision changed. Reload this page to continue.";
const revisionErrors = new Set(["app_revision_required", "invalid_app_revision", "stale_app_revision"]);
const messages = {
  busy: "A fixture is already running. Try again in a moment.",
  challenge_unavailable: "The pinned challenge is unavailable.",
  verifier_unavailable: "Trusted fixture verification is unavailable.",
};

let challenge;
let selectionVersion = 0;
let running = false;
let workbenchStale = false;
let onWorkbenchStale = null;

function make(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showQuestion(data) {
  const title = element("challenge-question");
  const changed = Object.keys(data.expected).find(
    (category) => data.observed[category] !== data.expected[category],
  );
  const index = changed === undefined ? -1 : data.prompt.indexOf(changed);
  if (index === -1) {
    title.textContent = data.prompt;
  } else {
    title.append(
      data.prompt.slice(0, index),
      make("em", changed),
      data.prompt.slice(index + changed.length),
    );
  }
}

function rangeLabel(citation) {
  if (citation.start_line === citation.end_line) return `Line ${citation.start_line}`;
  return `Lines ${citation.start_line}–${citation.end_line}`;
}

function codeLine(line, lineNumber) {
  const row = make("span", undefined, "source-line");
  const gutter = make("span", String(lineNumber), "line-number");
  gutter.setAttribute("aria-hidden", "true");
  const code = make("code", undefined, "line-text");
  const tokens = line.split(/\b(def|for|in|return|category_totals)\b/);
  tokens.forEach((token, index) => {
    if (index % 2 === 1) {
      code.append(make("span", token, token === "category_totals" ? "token-name" : "token-keyword"));
    } else {
      code.append(make("span", token));
    }
  });
  if (line.trim() === "totals[category] = amount") row.classList.add("assignment");
  row.append(gutter, code);
  return row;
}

function showSource(citations, prefix = "") {
  const sourceElement = (id) => element(prefix + id);
  const listing = sourceElement("source-listing");
  if (!listing) return;

  function selectCitation(citation, selected) {
    for (const button of listing.children) {
      button.setAttribute("aria-pressed", String(button === selected));
    }
    sourceElement("source-path").textContent = citation.path;
    sourceElement("citation-range").textContent = rangeLabel(citation);
    sourceElement("citation-sha").textContent = citation.sha256;
  }

  for (const citation of citations) {
    const button = make("button", undefined, "source-range");
    button.type = "button";
    button.setAttribute("aria-controls", prefix + "citation-details");
    const lines = citation.excerpt.replace(/\n$/, "").split("\n");
    button.setAttribute("aria-label", `${rangeLabel(citation)}. ${lines.map((line) => line.trim()).join(". ")}`);
    lines.forEach((line, index) => button.append(codeLine(line, citation.start_line + index)));
    button.addEventListener("click", () => selectCitation(citation, button));
    listing.append(button);
  }
  selectCitation(citations[0], listing.firstElementChild);
}

function labelValue(label, value) {
  const group = make("div");
  group.append(make("dt", label), make("dd", String(value)));
  return group;
}

function showExample({ example, observed, expected }) {
  const groups = new Map();
  example.forEach(([category, amount], index) => {
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push({ position: index + 1, amount });
  });

  const panels = [];
  const explanations = [];
  for (const [category, entries] of groups) {
    const changed = observed[category] !== expected[category];
    const panel = make("section", undefined, changed ? "entry-group changed" : "entry-group");
    const title = make("h3", category, "entry-title");
    panel.append(title);

    const tiles = make("ol", undefined, "tiles");
    tiles.setAttribute("aria-label", `${category} input entries`);
    entries.forEach(({ position, amount }, index) => {
      const tile = make("li", undefined, "tile");
      if (changed) tile.classList.add(index === entries.length - 1 ? "kept" : "overwritten");
      tile.append(make("span", `Entry ${position}`, "tile-position"), make("span", String(amount), "tile-value"));
      tiles.append(tile);
    });

    const totals = make("dl", undefined, "totals");
    totals.append(labelValue("Observed", observed[category]), labelValue("Expected", expected[category]));
    panel.append(tiles, totals);
    panels.push(panel);

    const last = entries.at(-1);
    if (changed && entries.length > 1 && last.amount === observed[category]) {
      const earlierAmounts = entries.slice(0, -1).map(({ amount }) => amount).join(" + ");
      const formula = entries.map(({ amount }) => amount).join(" + ");
      explanations.push(
        `For ${category}, ${last.amount} overwrites ${earlierAmounts}. The expected sum is ${formula} = ${expected[category]}.`,
      );
    }
  }
  element("example-entries").replaceChildren(...panels);
  element("example-explanation").textContent = explanations.join(" ");
}

function setRunStatus(message, state) {
  const status = element("run-status");
  status.className = state ? `run-status state-${state}` : "run-status";
  const icon = outcomeIcons[state];
  if (icon) {
    const marker = make("span", icon, "status-icon");
    marker.setAttribute("aria-hidden", "true");
    status.replaceChildren(marker, document.createTextNode(message));
  } else {
    status.textContent = message;
  }
}

function clearRun() {
  element("case-table").hidden = true;
  element("case-results").replaceChildren();
  const evidence = element("run-evidence");
  evidence.hidden = true;
  evidence.open = false;
  element("fixture-sha").textContent = "";
  element("spec-sha").textContent = "";
}

function totalsCell(totals) {
  const cell = make("td");
  for (const [category, amount] of Object.entries(totals)) {
    cell.append(make("code", `${category} ${amount}`));
  }
  return cell;
}

function caseRow(result) {
  const row = make("tr");
  const title = make("th", caseNames[result.id]);
  title.scope = "row";
  const outcome = make("td", undefined, `case-status state-${result.outcome}`);
  const icon = make("span", outcomeIcons[result.outcome]);
  icon.setAttribute("aria-hidden", "true");
  outcome.append(icon, result.outcome === "pass" ? "Pass" : "Fail");
  row.append(title, outcome);
  if (result.id === "published") {
    row.append(totalsCell(result.actual), totalsCell(result.expected));
  } else {
    const withheld = make("td", "Values withheld");
    withheld.colSpan = 2;
    row.append(withheld);
  }
  return row;
}

function renderResult(result, fixtureId) {
  if (result.schema_version !== 1 || result.challenge_id !== challenge.challenge_id
      || result.fixture_id !== fixtureId) {
    throw new Error("Unexpected fixture response");
  }
  switch (result.outcome) {
    case "pass":
    case "fail": {
      const cases = result.cases;
      if (cases.length !== 2 || !cases.some((row) => row.id === "published")
          || !cases.some((row) => row.id === "repeated-pair")
          || cases.some((row) => !["pass", "fail"].includes(row.outcome))) {
        throw new Error("Unexpected fixture cases");
      }
      const count = cases.filter((row) => row.outcome === "pass").length;
      element("case-results").replaceChildren(...cases.map(caseRow));
      element("case-table").hidden = false;
      element("fixture-sha").textContent = result.fixture_sha256;
      element("spec-sha").textContent = result.spec_sha256;
      element("run-evidence").hidden = false;
      setRunStatus(`${fixtureNames[fixtureId]} · ${count} of ${cases.length} cases passed.`, result.outcome);
      break;
    }
    case "timeout":
      setRunStatus("Fixture timed out. Run it again to retry.", "timeout");
      break;
    case "infrastructure_error":
      setRunStatus("Fixture execution failed. Run it again to retry.", "error");
      break;
    default:
      throw new Error("Unexpected fixture outcome");
  }
}

async function requestFixture(fixtureId, revision) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch("/api/v1/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-DevForge-App-Revision": revision,
      },
      body: JSON.stringify({ fixture_id: fixtureId }),
      signal: controller.signal,
    });
    const data = await response.json();
    const code = data.error?.code;
    const needsReload = response.ok ? data.app_revision !== revision : revisionErrors.has(code);
    return { response, data, code, needsReload };
  } finally {
    window.clearTimeout(timer);
  }
}

function invalidateWorkbench() {
  if (workbenchStale) return;
  workbenchStale = true;
  clearRun();
  element("fixture").disabled = true;
  element("run-fixture").disabled = true;
  setRunStatus(staleRevisionNotice, "error");
  const status = element("challenge-status");
  status.textContent = staleRevisionNotice;
  status.hidden = false;
  onWorkbenchStale?.(staleRevisionNotice);
}

async function runFixture(event) {
  event.preventDefault();
  const button = element("run-fixture");
  if (running || workbenchStale || button.disabled) return;

  running = true;
  const version = selectionVersion;
  const select = element("fixture");
  const fixtureId = select.value;
  button.setAttribute("aria-disabled", "true");
  clearRun();
  setRunStatus(`Running ${fixtureNames[fixtureId]}…`);

  try {
    const { response, data, code, needsReload } = await requestFixture(fixtureId, challenge.app_revision);
    if (needsReload) {
      invalidateWorkbench();
      return;
    }
    if (workbenchStale || version !== selectionVersion) return;
    if (!response.ok) {
      setRunStatus(messages[code] || "The fixture request failed. Try again.", "error");
      return;
    }
    renderResult(data, fixtureId);
  } catch {
    if (!workbenchStale && version === selectionVersion) {
      clearRun();
      setRunStatus("Trusted fixture verification is unavailable. Try again.", "error");
    }
  } finally {
    running = false;
    button.removeAttribute("aria-disabled");
  }
}

function renderChallenge(data) {
  element("challenge-id").textContent = data.challenge_id;
  element("challenge-version").textContent = `Version ${data.challenge_version}`;
  element("repository").textContent = data.repository;
  element("source-commit").textContent = data.commit;
  element("app-revision").textContent = data.app_revision;
  showQuestion(data);
  showSource(data.citations);
  showSource(data.citations, "evidence-");
  showExample(data);

  const select = element("fixture");
  select.disabled = false;
  element("run-fixture").disabled = false;
  for (const id of data.fixture_ids) {
    const option = make("option", fixtureNames[id]);
    option.value = id;
    select.append(option);
  }
  select.addEventListener("change", () => {
    selectionVersion += 1;
    clearRun();
    setRunStatus(`Ready to run ${fixtureNames[select.value]}.`);
  });
  element("fixture-form").addEventListener("submit", runFixture);
  setRunStatus(`Ready to run ${fixtureNames[select.value]}.`);
  for (const id of ["workspace", "overview-challenge", "evidence-content"]) {
    const section = element(id);
    if (section) section.hidden = false;
  }
}

async function loadChallenge() {
  const status = element("challenge-status");
  try {
    const response = await fetch("/api/v1/challenge", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Challenge request failed");
    const data = await response.json();
    if (data.schema_version !== 1) throw new Error("Unexpected challenge schema");
    renderChallenge(data);
    challenge = data;
    status.hidden = true;
  } catch {
    status.textContent = "The pinned challenge is unavailable. Reload to try again.";
  }
  if (typeof startPatchReview === "function") await startPatchReview(challenge ?? null);
  if (typeof appNavigation !== "undefined") appNavigation.reviewReady();
}

loadChallenge();
