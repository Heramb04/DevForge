"use strict";

const element = (id) => document.getElementById(id);
const fixtureNames = { baseline: "Baseline", incomplete: "Incomplete", reference: "Reference" };
const caseNames = { published: "Published example", "repeated-pair": "Held-back case" };
const outcomeIcons = { pass: "✓", fail: "×", timeout: "◷", error: "!" };
const revisionErrors = new Set(["app_revision_required", "invalid_app_revision", "stale_app_revision"]);
const messages = {
  busy: "A fixture is already running. Try again in a moment.",
  challenge_unavailable: "The pinned challenge is unavailable.",
  verifier_unavailable: "Trusted fixture verification is unavailable.",
};

let challenge;
let selectionVersion = 0;
let running = false;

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

function showSource(citations) {
  const listing = element("source-listing");

  function selectCitation(citation, selected) {
    for (const button of listing.children) {
      button.setAttribute("aria-pressed", String(button === selected));
    }
    element("source-path").textContent = citation.path;
    element("citation-range").textContent = rangeLabel(citation);
    element("citation-sha").textContent = citation.sha256;
  }

  for (const citation of citations) {
    const button = make("button", undefined, "source-range");
    button.type = "button";
    button.id = `source-lines-${citation.start_line}-${citation.end_line}`;
    button.setAttribute("aria-controls", "citation-details");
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

async function runFixture(event) {
  event.preventDefault();
  const button = element("run-fixture");
  if (running || button.disabled) return;

  running = true;
  const version = selectionVersion;
  const select = element("fixture");
  const fixtureId = select.value;
  button.setAttribute("aria-disabled", "true");
  clearRun();
  setRunStatus(`Running ${fixtureNames[fixtureId]}…`);

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch("/api/v1/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-DevForge-App-Revision": challenge.app_revision,
      },
      body: JSON.stringify({ fixture_id: fixtureId }),
      signal: controller.signal,
    });
    const data = await response.json();
    const code = data.error?.code;
    const needsReload = response.ok ? data.app_revision !== challenge.app_revision : revisionErrors.has(code);
    if (needsReload) {
      clearRun();
      select.disabled = true;
      button.disabled = true;
      setRunStatus("The workbench revision changed. Reload this page to run fixtures.", "error");
      return;
    }
    if (version !== selectionVersion) return;
    if (!response.ok) {
      setRunStatus(messages[code] || "The fixture request failed. Try again.", "error");
      return;
    }
    renderResult(data, fixtureId);
  } catch {
    if (version === selectionVersion) {
      clearRun();
      setRunStatus("Trusted fixture verification is unavailable. Try again.", "error");
    }
  } finally {
    window.clearTimeout(timer);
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
  element("workspace").hidden = false;
}

async function loadChallenge() {
  const status = element("challenge-status");
  let loadedChallenge = null;
  try {
    const response = await fetch("/api/v1/challenge", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Challenge request failed");
    const data = await response.json();
    if (data.schema_version !== 1) throw new Error("Unexpected challenge schema");
    challenge = data;
    renderChallenge(challenge);
    status.hidden = true;
    loadedChallenge = data;
  } catch {
    status.textContent = "The pinned challenge is unavailable. Reload to try again.";
  }
  await loadPractice(loadedChallenge);
}

const practiceStorageKey = "devforge.comprehension.practice.v1";
const practiceRules = ["A", "B", "C"];
const judgmentLabels = { met: "Met", not_met: "Not met", unassessed: "Unassessed" };
const fullRevision = /^[0-9a-f]{40}$/;
const sha256 = /^[0-9a-f]{64}$/;

function isFullRevision(value) {
  return typeof value === "string" && value.length === 40 && fullRevision.test(value);
}

function validatePractice(item, challengeData) {
  const source = item?.source;
  const cite = challengeData.citations.find(
    (citation) => citation.start_line === 3 && citation.end_line === 4,
  );
  const rubric = item?.rubric;
  if (item?.schema_version !== 1 || !isFullRevision(item.app_revision)
      || item.app_revision !== challengeData.app_revision || item.challenge_id !== challengeData.challenge_id
      || !isFullRevision(source?.commit) || !isFullRevision(challengeData.commit)
      || source.commit !== challengeData.commit || !cite || source.path !== cite.path
      || source.start_line !== cite.start_line || source.end_line !== cite.end_line || source.sha256 !== cite.sha256
      || rubric?.exercise !== "category-order-transfer@1" || rubric.id !== "category-order-rubric@1"
      || !sha256.test(item.item_sha256) || !sha256.test(item.rubric_sha256)
      || !Array.isArray(item.records) || item.records.length !== 3
      || !item.records.every((row) => Array.isArray(row) && row.length === 2
        && typeof row[0] === "string" && Number.isSafeInteger(row[1]))
      || !Array.isArray(item.questions) || item.questions.length !== 3
      || !item.questions.every((question) => typeof question === "string" && question.trim())
      || !Array.isArray(item.choices) || item.choices.length !== practiceRules.length
      || !item.choices.every((choice, index) => Array.isArray(choice) && choice.length === 2
        && choice[0] === practiceRules[index] && typeof choice[1] === "string" && choice[1].trim())
      || !Array.isArray(rubric.criteria?.prediction) || rubric.criteria.prediction.length !== 3
      || !rubric.criteria.prediction.every(Number.isSafeInteger)
      || !practiceRules.includes(rubric.criteria.rule) || rubric.unsure !== "unassessed"
      || typeof item.explanations?.prediction !== "string" || typeof item.explanations?.rule !== "string") {
    throw new Error("Unexpected or stale practice item");
  }
}

function practiceInteger(raw) {
  const value = raw.trim().replace(/^−/, "-");
  if (!/^[+-]?\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number || 0 : null;
}

function practiceJudgments(item, { prediction, rule }) {
  const key = item.rubric.criteria;
  const predictionMatches = prediction.every((value, index) => value === key.prediction[index]);
  return {
    prediction: prediction.includes(null) ? "unassessed" : predictionMatches ? "met" : "not_met",
    rule: rule === null ? "unassessed" : rule === key.rule ? "met" : "not_met",
  };
}

function practiceRecord(item, answers) {
  return {
    schema_version: 1,
    exercise_id: item.rubric.exercise,
    rubric_id: item.rubric.id,
    item_sha256: item.item_sha256,
    rubric_sha256: item.rubric_sha256,
    app_revision: item.app_revision,
    source_revision: item.source.commit,
    prediction: answers.prediction,
    rule: answers.rule,
    judgments: practiceJudgments(item, answers),
  };
}

function checkedSavedPractice(item, raw) {
  if (raw.length > 4096) throw new Error("Unexpected saved practice length");
  const saved = JSON.parse(raw);
  if (!saved || !Array.isArray(saved.prediction) || saved.prediction.length !== 3
      || !saved.prediction.every((value) => value === null || Number.isSafeInteger(value))
      || (saved.rule !== null && !practiceRules.includes(saved.rule))
      || !isFullRevision(saved.app_revision)) {
    throw new Error("Invalid saved practice answers");
  }

  // A saved app revision may be older if the item, rubric and cited source are the same.
  const recomputed = practiceRecord(item, saved);
  recomputed.app_revision = saved.app_revision;
  const { judgments } = recomputed;
  if (Object.keys(saved).length !== Object.keys(recomputed).length
      || Object.keys(recomputed).some((key) => !Object.hasOwn(saved, key))
      || Object.keys(recomputed).some((key) => !["prediction", "judgments"].includes(key)
        && saved[key] !== recomputed[key])
      || !saved.judgments || Object.keys(saved.judgments).length !== 2
      || saved.judgments.prediction !== judgments.prediction || saved.judgments.rule !== judgments.rule) {
    throw new Error("Incompatible saved practice");
  }
  return recomputed;
}

function showPracticeAssessment(item, result, ruleResponse) {
  const prediction = result.prediction.map((value) => value ?? "—").join(", ");
  const feedback = (criterion, title, response, incomplete) => {
    const judgment = result.judgments[criterion];
    const card = make("div", undefined, "practice-feedback");
    const outcome = make("span", judgmentLabels[judgment], `practice-judgment judgment-${judgment}`);
    const heading = make("h3", title);
    heading.append(outcome);
    card.append(heading, make("p", response), make("p", judgment === "unassessed"
      ? incomplete : item.explanations[criterion]));
    return card;
  };
  element("practice-assessment").replaceChildren(
    feedback("prediction", "Prediction", `Your totals were ${prediction}.`, "Enter three valid whole numbers to assess the prediction."),
    feedback("rule", "Rule", ruleResponse, "Choose a rule to assess it."),
    make("p", "You can check again for practice.", "practice-note"),
  );
}

function renderPracticeFields(item) {
  const prediction = element("practice-prediction");
  const inputs = item.questions.map((question, index) => {
    const label = make("label", question);
    const input = make("input");
    input.id = `practice-total-${index + 1}`;
    input.type = "text";
    input.spellcheck = false;
    input.setAttribute("aria-describedby", "practice-integer-note");
    label.htmlFor = input.id;
    const field = make("div");
    field.append(label, input);
    prediction.append(field);
    return input;
  });
  for (const [value, label] of [...item.choices, ["unsure", "Unsure"]]) {
    const choice = make("label", undefined, "practice-choice");
    const radio = make("input");
    radio.name = "practice-rule";
    radio.type = "radio";
    radio.value = value;
    choice.append(radio, make("span", value === "unsure" ? label : `${value}. ${label}`));
    element("practice-choices").append(choice);
  }
  return inputs;
}

function wirePracticeStorage() {
  const save = element("practice-save");
  const remove = element("practice-delete");
  const storageStatus = element("practice-storage-status");
  let record = null;
  let savedRaw;
  let stale = false;

  function updateActions() {
    const hasSaved = typeof savedRaw === "string";
    save.textContent = hasSaved ? "Replace saved practice" : "Save practice";
    save.disabled = record === null || savedRaw === undefined || stale;
    remove.disabled = !hasSaved || stale;
  }

  function readSaved() {
    try {
      savedRaw = localStorage.getItem(practiceStorageKey);
      storageStatus.textContent = "";
    } catch {
      savedRaw = undefined;
      storageStatus.textContent = "Browser storage is unavailable.";
    }
    updateActions();
  }
  readSaved();

  function changeSaved(action, errorMessage) {
    try {
      const storage = localStorage;
      if (storage.getItem(practiceStorageKey) !== savedRaw) {
        stale = true;
        storageStatus.textContent = "Saved practice changed in another tab. Reload before saving or deleting.";
      } else {
        action(storage);
      }
      updateActions();
    } catch {
      storageStatus.textContent = errorMessage;
    }
  }

  save.addEventListener("click", () => {
    if (save.disabled) return;
    changeSaved((storage) => {
      const replacement = savedRaw !== null;
      const next = JSON.stringify(record);
      storage.setItem(practiceStorageKey, next);
      savedRaw = next;
      storageStatus.textContent = replacement ? "Saved practice replaced." : "Practice saved to this browser.";
    }, "Could not save practice to this browser.");
  });
  remove.addEventListener("click", () => {
    if (remove.disabled) return;
    changeSaved((storage) => {
      storage.removeItem(practiceStorageKey);
      savedRaw = null;
      storageStatus.textContent = "Saved practice deleted.";
    }, "Could not delete saved practice.");
  });

  return {
    restore(item) {
      if (stale) return null;
      // The exercise fetch can finish after another tab changes the record.
      readSaved();
      if (typeof savedRaw !== "string") return null;
      try {
        const saved = checkedSavedPractice(item, savedRaw);
        storageStatus.textContent = "Saved practice loaded from this browser.";
        return saved;
      } catch {
        storageStatus.textContent = "Saved practice could not be validated. You can explicitly replace or delete it.";
        return null;
      }
    },
    setAssessment(assessment) {
      record = assessment;
      updateActions();
    },
  };
}

function wirePractice(item, inputs, storage) {
  const form = element("practice-form");
  const assessment = element("practice-assessment");
  let checked = storage.restore(item);
  if (checked !== null) {
    inputs.forEach((input, index) => {
      input.value = checked.prediction[index] === null ? "" : String(checked.prediction[index]);
    });
    if (checked.rule !== null) form.elements["practice-rule"].value = checked.rule;
    showPracticeAssessment(item, checked, checked.rule === null ? "No rule selected." : `You chose rule ${checked.rule}.`);
    storage.setAssessment(practiceRecord(item, checked));
  }

  form.addEventListener("input", () => {
    if (checked === null) return;
    checked = null;
    assessment.textContent = "Answers changed. Check practice again.";
    storage.setAssessment(null);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const selected = form.elements["practice-rule"].value;
    checked = practiceRecord(item, {
      prediction: inputs.map((input) => practiceInteger(input.value)),
      rule: practiceRules.includes(selected) ? selected : null,
    });
    const ruleResponse = selected === "unsure" ? "You chose Unsure."
      : checked.rule === null ? "No rule selected." : `You chose rule ${checked.rule}.`;
    showPracticeAssessment(item, checked, ruleResponse);
    storage.setAssessment(checked);
  });
}

const practiceControls = {
  "practice-status": "p",
  "practice-source": "button",
  "practice-content": "div",
  "practice-records": "ol",
  "practice-form": "form",
  "practice-prediction": "div",
  "practice-choices": "div",
  "practice-assessment": "div",
  "practice-save": "button",
  "practice-delete": "button",
  "practice-storage-status": "p",
};

async function loadPractice(challengeData) {
  const section = element("practice");
  if (!section) return;
  const status = element("practice-status");
  const compatible = section.dataset.practiceUi === "1" && Object.entries(practiceControls).every(([id, tag]) => {
    const control = element(id);
    return control?.localName === tag && section.contains(control);
  });
  if (!compatible) {
    if (status) status.textContent = "Reload this page to open comprehension practice.";
    return;
  }

  try {
    const storage = wirePracticeStorage();
    if (!challengeData) {
      status.textContent = "Comprehension practice is unavailable.";
      element("main").append(section);
      return;
    }
    const response = await fetch("/api/v1/comprehension", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Practice unavailable");
    const item = await response.json();
    validatePractice(item, challengeData);
    const source = element(`source-lines-${item.source.start_line}-${item.source.end_line}`);
    const sourceLink = element("practice-source");
    sourceLink.addEventListener("click", () => {
      source.click();
      source.focus();
    });
    for (const [category, amount] of item.records) {
      const signed = amount < 0 ? `−${Math.abs(amount)}` : `+${amount}`;
      element("practice-records").append(make("li", `${category} ${signed}`));
    }
    wirePractice(item, renderPracticeFields(item), storage);
    sourceLink.hidden = false;
    element("practice-content").hidden = false;
    status.hidden = true;
  } catch {
    status.textContent = "Comprehension practice is unavailable. Reload to try again.";
  }
}

loadChallenge();
