"use strict";

async function loadHomeEvidence() {
  const element = (id) => document.getElementById(id);
  const status = element("home-status");
  try {
    const response = await fetch("/api/v1/challenge", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Evidence unavailable");
    const challenge = await response.json();
    const source = challenge.citations.find((cite) => cite.start_line <= 4 && cite.end_line >= 4);
    const line = source.excerpt.split("\n")[4 - source.start_line]?.trim();
    if (challenge.challenge_id !== "category-totals-v1" || !line || !Number.isInteger(challenge.expected.tools)) {
      throw new Error("Incomplete evidence");
    }
    element("home-input").textContent = challenge.example.map(([key, value]) => `${key} ${value}`).join(", ");
    element("home-source").textContent = line;
    element("home-expected").textContent = `tools → ${challenge.expected.tools}`;
    element("home-planes").hidden = false;
    status.hidden = true;
  } catch {
    status.textContent = "Pinned evidence is unavailable. You can still open the workbench.";
  }
}

loadHomeEvidence();
