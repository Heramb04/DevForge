"use strict";

const reviewKey = "devforge.patch-review.practice.v2";
const priorReviewKey = "devforge.comprehension.practice.v1";
const startedReviewPanels = new WeakSet();
const reviewSha = (value, length) => typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);

function reviewInteger(raw) {
  const text = raw.trim().replace(/^−/, "-");
  if (!/^[+-]?\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value || 0 : null;
}

function reviewNumbers(values, count) {
  return Array.isArray(values) && values.length === count && values.every(Number.isSafeInteger);
}

function reviewRecords(rows) {
  return Array.isArray(rows) && rows.length === 3
    && rows.every((row) => Array.isArray(row) && row.length === 2
      && typeof row[0] === "string" && Number.isSafeInteger(row[1]));
}

function reviewMatches(item, data) {
  const source = item?.source;
  const rubric = item?.rubric;
  return item?.schema_version === 1 && item.item_id === "category-patch-review@2"
    && item.rubric_id === "category-patch-review-rubric@2" && item.rubric_id === rubric?.id
    && item.challenge_id === data.challenge_id && reviewSha(item.app_revision, 40)
    && item.app_revision === data.app_revision && reviewSha(item.original_commit, 40)
    && item.original_commit === data.commit && reviewSha(item.item_sha256, 64)
    && reviewSha(item.rubric_sha256, 64) && reviewSha(source?.commit, 40)
    && source.path === "verification/incomplete.py" && source.start_line === 7 && source.end_line === 15
    && reviewSha(source.sha256, 64) && reviewSha(source.excerpt_sha256, 64)
    && reviewSha(source.focus?.sha256, 64) && source.focus.start_line === 11 && source.focus.end_line === 14
    && typeof source.excerpt === "string" && source.excerpt.endsWith("\n")
    && source.excerpt.slice(0, -1).split("\n").length === 9
    && item.fixture?.id === "incomplete" && item.fixture.sha256 === source.sha256
    && reviewSha(item.fixture.spec_sha256, 64) && reviewRecords(item.prediction_input)
    && reviewRecords(item.transfer_input) && item.transfer_change?.index === 1
    && item.transfer_change.category === "wire" && typeof item.hint === "string"
    && reviewNumbers(rubric.prediction, 2) && reviewNumbers(rubric.transfer, 4) && rubric.citation_line === 12
    && Array.isArray(rubric.reflection) && rubric.reflection.length === 3
    && rubric.reflection.every((line) => typeof line === "string" && line.length > 0);
}

function patchReplyMatches(item, reply) {
  return reply?.schema_version === 1 && reply.app_revision === item.app_revision
    && reply.challenge_id === item.challenge_id && reply.fixture_id === item.fixture.id
    && reply.fixture_sha256 === item.fixture.sha256 && reply.spec_sha256 === item.fixture.spec_sha256;
}

function sameNumbers(values, key) {
  return values.every((value, index) => value === key[index]);
}

function reviewChecks(item, prediction, citation, transfer) {
  return {
    prediction: sameNumbers(prediction, item.rubric.prediction),
    citation: citation.start_line <= item.rubric.citation_line && item.rubric.citation_line <= citation.end_line,
    transfer: sameNumbers(transfer, item.rubric.transfer),
  };
}

function reviewRecord(item, prediction, citation, transfer) {
  return {
    schema_version: 2, item_id: item.item_id, item_sha256: item.item_sha256,
    rubric_id: item.rubric_id, rubric_sha256: item.rubric_sha256,
    app_revision: item.app_revision, source_revision: item.source.commit,
    prediction, citation, transfer, criteria: reviewChecks(item, prediction, citation, transfer),
  };
}

function checkedReviewRecord(item, raw) {
  if (raw.length > 4096) return null;
  const saved = JSON.parse(raw);
  const cite = saved?.citation;
  if (!saved || !reviewNumbers(saved.prediction, 2) || !reviewNumbers(saved.transfer, 4)
      || !reviewSha(saved.app_revision, 40) || !cite || !Number.isInteger(cite.start_line)
      || cite.start_line < item.source.start_line || cite.end_line !== cite.start_line
      || cite.end_line > item.source.end_line || Object.keys(cite).length !== 2) return null;
  const rebuilt = reviewRecord(item, saved.prediction, cite, saved.transfer);
  // Preserve provenance when validating a record for the historical label.
  rebuilt.app_revision = saved.app_revision;
  if (Object.keys(saved).length !== Object.keys(rebuilt).length
      || Object.entries(rebuilt).some(([key, value]) => !Object.hasOwn(saved, key)
        || (!["prediction", "citation", "transfer", "criteria"].includes(key) && saved[key] !== value))
      || !saved.criteria || Object.keys(saved.criteria).length !== 3
      || Object.entries(rebuilt.criteria).some(([key, value]) => saved.criteria[key] !== value)) return null;
  return rebuilt;
}

function reviewStorage() {
  const save = element("save-review");
  const remove = element("delete-review");
  const removePrior = element("delete-prior");
  const status = element("review-storage-status");
  const summary = element("saved-review");
  const snapshots = new Map();
  const stale = new Set();
  let record = null;
  let savingDisabled = false;

  function update() {
    const hasSaved = typeof snapshots.get(reviewKey) === "string";
    const hasPrior = typeof snapshots.get(priorReviewKey) === "string";
    save.textContent = hasSaved ? "Replace saved practice" : "Save practice in this browser";
    save.disabled = savingDisabled || record === null || !snapshots.has(reviewKey) || stale.has(reviewKey);
    remove.disabled = !hasSaved || stale.has(reviewKey);
    element("prior-practice").hidden = !hasPrior;
    removePrior.disabled = !hasPrior || stale.has(priorReviewKey);
  }

  function read(key) {
    try {
      snapshots.set(key, localStorage.getItem(key));
    } catch {
      snapshots.delete(key);
      status.textContent = "Browser storage is unavailable.";
    }
    update();
  }

  function change(key, action, failure) {
    try {
      const storage = localStorage;
      if (storage.getItem(key) !== snapshots.get(key)) {
        stale.add(key);
        status.textContent = "Practice changed in another tab. Reload before saving or deleting.";
      } else {
        action(storage);
      }
      update();
    } catch {
      status.textContent = failure;
    }
  }

  function deleteRecord(key) {
    change(key, (storage) => {
      storage.removeItem(key);
      snapshots.set(key, null);
      if (key === reviewKey) summary.textContent = "";
      status.textContent = key === reviewKey ? "Saved review deleted." : "Prior practice deleted.";
    }, "Could not delete practice from this browser.");
  }

  function show(saved) {
    const marks = Object.entries(saved.criteria)
      .map(([name, met]) => `${name} ${met ? "met" : "not met"}`).join(", ");
    summary.textContent = `Saved structured review · prediction ${saved.prediction.join(" / ")} · line ${saved.citation.start_line} · transfer ${saved.transfer.join(" / ")} · ${marks}.`;
  }

  read(reviewKey);
  read(priorReviewKey);
  save.addEventListener("click", () => {
    if (save.disabled) return;
    change(reviewKey, (storage) => {
      const replacing = snapshots.get(reviewKey) !== null;
      const raw = JSON.stringify(record);
      storage.setItem(reviewKey, raw);
      snapshots.set(reviewKey, raw);
      show(record);
      status.textContent = replacing ? "Saved practice replaced." : "Practice saved in this browser.";
    }, "Could not save practice in this browser.");
  });
  remove.addEventListener("click", () => { if (!remove.disabled) deleteRecord(reviewKey); });
  removePrior.addEventListener("click", () => { if (!removePrior.disabled) deleteRecord(priorReviewKey); });
  return {
    restore(item) {
      if (stale.has(reviewKey)) return;
      read(reviewKey);
      const raw = snapshots.get(reviewKey);
      if (typeof raw !== "string") return;
      try {
        const saved = checkedReviewRecord(item, raw);
        if (!saved) throw new Error("Invalid record");
        if (saved.app_revision === item.app_revision) {
          show(saved);
        } else {
          summary.textContent = `Historical review from app revision ${saved.app_revision}. You can delete it or complete this review to replace it.`;
        }
      } catch {
        status.textContent = "Saved review could not be validated. You can explicitly replace or delete it.";
      }
    },
    setRecord(value) {
      record = value;
      update();
    },
    disableSaving() {
      savingDisabled = true;
      record = null;
      update();
    },
  };
}

function showPatchSource(item, choose) {
  const source = item.source;
  element("patch-source-path").textContent = source.path;
  const picker = element("review-citation-picker");
  const list = element("patch-lines");
  for (const [index, line] of source.excerpt.slice(0, -1).split("\n").entries()) {
    const number = source.start_line + index;
    const button = make("button", undefined, "source-range");
    button.type = "button";
    button.id = `patch-line-${number}`;
    button.setAttribute("aria-label", `Line ${number}. ${line.trim()}`);
    button.setAttribute("aria-pressed", "false");
    button.append(codeLine(line, number));
    button.addEventListener("click", () => choose(number));
    list.append(button);
    const option = make("option", `Line ${number}`);
    option.value = String(number);
    picker.append(option);
  }
  picker.addEventListener("change", () => choose(picker.value ? Number(picker.value) : null));
  element("patch-provenance").append(
    labelValue("Source commit", source.commit),
    labelValue("Full file SHA-256", source.sha256),
    labelValue("Lines 7–15 SHA-256", source.excerpt_sha256),
    labelValue("Lines 11–14 SHA-256", source.focus.sha256),
  );
  element("patch-source-section").hidden = false;
}

function fillReviewRecords(id, records) {
  element(id).replaceChildren(...records.map(([category, amount]) =>
    make("li", `${category} ${amount < 0 ? "−" : "+"}${Math.abs(amount)}`)));
}

function setReviewStage(stage) {
  for (const name of ["predict", "revise", "run", "transfer"]) {
    const step = element(`review-stage-${name}`);
    if (name === stage) step?.setAttribute("aria-current", "step");
    else step?.removeAttribute("aria-current");
  }
}

function wirePatchRun(item, invalidate, setCompleted) {
  const button = element("run-patch");
  const status = element("patch-run-status");
  const table = element("patch-case-table");
  const results = element("patch-case-results");
  let active = false;
  button.addEventListener("click", async () => {
    if (active || workbenchStale || button.disabled) return;
    active = true;
    setCompleted(false);
    setReviewStage("run");
    button.setAttribute("aria-disabled", "true");
    results.replaceChildren();
    table.hidden = true;
    status.textContent = "Running the pinned candidate fixture…";
    try {
      const { response, data, code, needsReload } = await requestFixture(item.fixture.id, item.app_revision);
      if (workbenchStale) return;
      if (needsReload) {
        invalidateWorkbench();
      } else if (response.ok && !patchReplyMatches(item, data)) {
        invalidate("Patch evidence changed. Reload this page to review the patch.");
      } else if (!response.ok) {
        status.textContent = code === "busy" ? "The verifier is busy. Try again in a moment."
          : "Patch verification is unavailable. Try again.";
      } else if (data.outcome === "timeout" || data.outcome === "infrastructure_error") {
        status.textContent = data.outcome === "timeout" ? "Patch verification timed out."
          : "Patch verification encountered an infrastructure failure.";
      } else if (Array.isArray(data.cases) && data.cases.length === 2
          && data.cases[0].id === "published" && data.cases[1].id === "repeated-pair"
          && ["pass", "fail"].includes(data.outcome)
          && data.cases.every((row) => ["pass", "fail"].includes(row.outcome))) {
        results.replaceChildren(...data.cases.map(caseRow));
        table.hidden = false;
        const [published, heldBack] = data.cases;
        status.textContent = `Published example ${published.outcome === "pass" ? "passed" : "failed"}. Held-back case ${heldBack.outcome === "pass" ? "passed" : "failed"}.`;
        setCompleted(true);
        setReviewStage("transfer");
      } else {
        invalidate("Patch evidence could not be verified. Reload this page to review the patch.");
      }
    } catch {
      if (!workbenchStale) status.textContent = "Patch verification is unavailable. Try again.";
    } finally {
      active = false;
      button.removeAttribute("aria-disabled");
    }
  });
}

function wireWrittenReview(item, storage) {
  let selected = null;
  let initial = null;
  let current = null;
  let transfer = null;
  let predictionEdited = false;
  let verificationCompleted = false;
  const reviewForm = element("prediction-form");
  const transferForm = element("transfer-form");
  function updateSave() {
    storage.setRecord(verificationCompleted && !predictionEdited && current?.written && transfer
      ? reviewRecord(item, current.prediction, current.citation, transfer) : null);
  }

  function choose(number) {
    selected = number;
    element("review-citation-picker").value = number === null ? "" : String(number);
    element("review-citation").textContent = number === null ? "No candidate line selected." : `Citing candidate line ${number}.`;
    for (const button of element("patch-lines").children) {
      button.setAttribute("aria-pressed", String(button.id === `patch-line-${number}`));
    }
    changed();
  }
  function changed() {
    if (!current) return;
    predictionEdited = true;
    setReviewStage("revise");
    element("prediction-status").textContent = "Review edited. Check your revision to update the comparison.";
    updateSave();
  }

  showPatchSource(item, choose);
  fillReviewRecords("review-input", item.prediction_input);
  fillReviewRecords("transfer-input", item.transfer_input);
  fillReviewRecords("transfer-changed", item.transfer_input.map(([category, amount], index) =>
    [index === item.transfer_change.index ? item.transfer_change.category : category, amount]));
  element("review-hint-text").textContent = item.hint;
  element("reflection-rubric").replaceChildren(...item.rubric.reflection.map((text) => make("li", text)));

  const hint = element("review-hint");
  const hintButton = element("review-hint-button");
  hintButton.addEventListener("click", () => {
    hint.hidden = !hint.hidden;
    hintButton.setAttribute("aria-expanded", String(!hint.hidden));
    hintButton.textContent = hint.hidden ? "Show a hint" : "Hide the hint";
  });
  element("review-hint-source").addEventListener("click", (event) => {
    event.preventDefault();
    element("patch-line-12").focus();
  });

  reviewForm.addEventListener("input", changed);
  reviewForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const prediction = ["review-returned", "review-required"].map((id) => reviewInteger(element(id).value));
    if (prediction.includes(null) || selected === null) {
      element("prediction-status").textContent = "Enter both whole-number totals and select a candidate line.";
      return;
    }
    const prose = element("review-recommendation").value.trim();
    const citation = { start_line: selected, end_line: selected };
    current = { prediction, citation, prose, written: prose.length > 0 };
    initial ??= current;
    predictionEdited = false;
    const comparison = [["Initial prediction", initial]];
    if (current !== initial) comparison.push(["Revised prediction", current]);
    element("review-comparison").replaceChildren(...comparison.map(([title, answer]) => {
      const box = make("section");
      box.append(make("h3", title),
        make("p", `Returned ${answer.prediction[0]} · required ${answer.prediction[1]} · line ${answer.citation.start_line}`),
        make("p", answer.prose || "Recommendation unanswered."));
      return box;
    }));
    const numbers = sameNumbers(prediction, item.rubric.prediction) ? "meet the key" : "need revision";
    const evidence = selected === item.rubric.citation_line ? "identifies the guard" : "does not identify the guard";
    const next = current === initial ? "Inspect the hint or run the patch when ready."
      : "Run the patch or continue to transfer if you already have a verdict.";
    element("prediction-status").textContent = `Prediction totals ${numbers}. The cited line ${evidence}. ${next}`;
    element("check-prediction").textContent = "Check revision";
    const revision = element("review-revision");
    if (revision) revision.hidden = false;
    element("review-after-prediction").hidden = false;
    setReviewStage(verificationCompleted ? "transfer" : current === initial ? "revise" : "run");
    updateSave();
  });

  transferForm.addEventListener("input", () => {
    if (transfer === null) return;
    transfer = null;
    element("transfer-status").textContent = "Transfer edited. Check it again to update the result.";
    updateSave();
  });
  transferForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!verificationCompleted) return;
    const values = [1, 2, 3, 4].map((index) => reviewInteger(element(`transfer-${index}`).value));
    if (values.includes(null) || !element("transfer-explanation").value.trim()) {
      element("transfer-status").textContent = "Enter all four whole-number totals and a sentence explaining the difference.";
      return;
    }
    transfer = values;
    const answer = item.rubric.transfer;
    const met = sameNumbers(values, answer);
    element("transfer-status").textContent = `Transfer totals ${met ? "meet the key" : "need revision"}. For the first input, the candidate returns ${answer[0]} and the required total is ${answer[1]}. For the changed input, the candidate returns ${answer[2]} and the required total is ${answer[3]}.`;
    updateSave();
  });

  return (completed) => {
    verificationCompleted = completed;
    element("review-transfer").hidden = !completed;
    element("transfer-gate").hidden = completed;
    updateSave();
  };
}

async function startPatchReview(challengeData) {
  const section = element("patch-review");
  if (section?.dataset.reviewUi !== "2" || startedReviewPanels.has(section)) return;
  const status = element("review-load");
  const steps = element("review-steps");
  if (!status || !steps) return;
  startedReviewPanels.add(section);
  try {
    const storage = reviewStorage();
    function disableReview(message) {
      storage.disableSaving();
      steps.hidden = true;
      element("patch-source-section").hidden = true;
      element("run-patch").disabled = true;
      element("patch-case-table").hidden = true;
      element("patch-case-results").replaceChildren();
      element("patch-run-status").textContent = "";
      setReviewStage(null);
      status.textContent = message;
      status.hidden = false;
    }
    onWorkbenchStale = disableReview;
    if (!challengeData) {
      disableReview("Pinned patch review is unavailable.");
      // Older workbenches hide #workspace when the challenge cannot load.
      if (!section.closest("#review")) element("main").append(section);
      return;
    }
    if (workbenchStale) {
      disableReview(staleRevisionNotice);
      return;
    }
    const response = await fetch("/api/v1/patch-review", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Review unavailable");
    const item = await response.json();
    if (workbenchStale) return;
    if (reviewSha(item?.app_revision, 40) && reviewSha(challengeData.app_revision, 40)
        && item.app_revision !== challengeData.app_revision) {
      invalidateWorkbench();
      return;
    }
    if (!reviewMatches(item, challengeData)) throw new Error("Review evidence mismatch");
    const setCompleted = wireWrittenReview(item, storage);
    wirePatchRun(item, disableReview, setCompleted);
    storage.restore(item);
    status.hidden = true;
    steps.hidden = false;
  } catch {
    if (workbenchStale) return;
    steps.hidden = true;
    const source = element("patch-source-section");
    if (source) source.hidden = true;
    setReviewStage(null);
    status.textContent = "Pinned patch review is unavailable. Reload to try again.";
    status.hidden = false;
  }
}
