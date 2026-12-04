"use strict";

const homeById = (id) => document.getElementById(id);
const homeSha = (value) => typeof value === "string" && value.length === 40 && /^[0-9a-f]+$/.test(value);
const captions = {
  rest: ["Overview", "Original assignment, candidate accumulation and the published totals."],
  change: ["Candidate · line 14", "The candidate adds the amount to the existing category total."],
  source: ["Original · line 4", "The original assigns the amount directly to the category."],
  example: ["Published example", "Compare the original tools total with the expected result."],
};

function excerptLine(citation, number) {
  if (!citation || !Number.isInteger(citation.start_line) || !Number.isInteger(citation.end_line)
      || citation.start_line > number || citation.end_line < number || typeof citation.excerpt !== "string") {
    return null;
  }
  return citation.excerpt.split("\n")[number - citation.start_line]?.trim() || null;
}

async function fetchHomeJson(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("Evidence unavailable");
  return response.json();
}

async function loadHomeEvidence() {
  const status = homeById("home-status");
  status.textContent = "Loading pinned evidence…";
  try {
    const [challenge, review] = await Promise.all([
      fetchHomeJson("/api/v1/challenge"), fetchHomeJson("/api/v1/patch-review"),
    ]);
    if (challenge.schema_version !== 1 || review.schema_version !== 1
        || challenge.challenge_id !== "category-totals-v1" || review.challenge_id !== challenge.challenge_id
        || !homeSha(challenge.app_revision) || review.app_revision !== challenge.app_revision
        || !homeSha(challenge.commit) || review.original_commit !== challenge.commit
        || review.source?.path !== "verification/incomplete.py") {
      throw new Error("Evidence revision mismatch");
    }

    const original = excerptLine(challenge.citations.find((cite) => cite.start_line <= 4 && cite.end_line >= 4), 4);
    const candidate = excerptLine(review.source, 14);
    const observed = challenge.observed?.tools;
    const expected = challenge.expected?.tools;
    if (!original || !candidate || !Number.isSafeInteger(observed) || !Number.isSafeInteger(expected)
        || !Array.isArray(challenge.example) || challenge.example.length === 0
        || !challenge.example.every((row) => Array.isArray(row) && row.length === 2
          && typeof row[0] === "string" && Number.isSafeInteger(row[1]))) {
      throw new Error("Incomplete evidence");
    }
    const text = {
      "home-source": original,
      "cite-code": original,
      "home-patch": candidate,
      "inspect-code": candidate,
      "home-observed": `tools → ${observed}`,
      "compare-observed": `tools → ${observed}`,
      "home-expected": `tools → ${expected}`,
      "compare-expected": `tools → ${expected}`,
      "home-input": challenge.example.map(([category, amount]) => `${category} ${amount}`).join(", "),
    };
    for (const [id, value] of Object.entries(text)) homeById(id).textContent = value;
    homeById("figure-caption").hidden = false;
    status.hidden = true;
  } catch {
    status.textContent = "Pinned evidence is unavailable. You can still open the workbench.";
  }
}

function followChapters() {
  const figure = homeById("patch-evidence");
  const chapters = Array.from(document.querySelectorAll(".chapter"));
  const links = Array.from(document.querySelectorAll(".chapter-links a"));
  let stage = "rest";
  let queued = false;
  let destination = null;

  function update() {
    queued = false;
    let current = null;
    if (destination && destination.scrollY !== window.scrollY) destination = null;
    if (destination) {
      current = destination.chapter;
    } else {
      const guide = window.innerHeight * 0.55;
      for (const chapter of chapters) {
        if (chapter.getBoundingClientRect().top <= guide) current = chapter;
      }
    }
    const next = current?.dataset.stage ?? "rest";
    if (next === stage) return;
    figure.classList.replace(`stage-${stage}`, `stage-${next}`);
    stage = next;
    const [label, caption] = captions[stage];
    homeById("figure-layer").textContent = label;
    homeById("figure-caption").textContent = caption;
    for (const chapter of chapters) chapter.classList.toggle("is-current", chapter === current);
    for (const link of links) {
      if (current && link.hash === `#${current.id}`) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  }

  function schedule() {
    if (queued) return;
    queued = true;
    window.requestAnimationFrame(update);
  }

  function rememberDestination() {
    const chapter = chapters.find((section) => window.location.hash === `#${section.id}`);
    destination = chapter ? { chapter, scrollY: window.scrollY } : null;
    schedule();
  }

  for (const link of links) {
    link.addEventListener("click", () => window.requestAnimationFrame(rememberDestination));
  }
  window.addEventListener("hashchange", rememberDestination);
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", () => {
    destination = null;
    schedule();
  });
  rememberDestination();
}

followChapters();
loadHomeEvidence();
