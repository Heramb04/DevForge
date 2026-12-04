"use strict";

const sourcePath = "fixtures/category_totals.py";
const candidatePath = "verification/incomplete.py";
const challengeId = "category-totals-v1";
const stages = ["source", "patch", "evidence"];
const poses = { source: [13, -16], patch: [10, -10], evidence: [16, -20] };

function isRevision(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

function lineFrom(citation, path, number) {
  if (citation?.path !== path || !Number.isSafeInteger(citation.start_line)
      || !Number.isSafeInteger(citation.end_line) || citation.start_line < 1
      || citation.start_line > number || citation.end_line < number
      || typeof citation.excerpt !== "string") return null;
  return citation.excerpt.split("\n")[number - citation.start_line]?.trim() || null;
}

function readMarketingEvidence(challenge, review) {
  if (challenge?.schema_version !== 1 || review?.schema_version !== 1
      || challenge.challenge_id !== challengeId || review.challenge_id !== challenge.challenge_id
      || !isRevision(challenge.app_revision) || review.app_revision !== challenge.app_revision
      || !isRevision(challenge.commit) || review.original_commit !== challenge.commit
      || !Array.isArray(challenge.citations)) return null;

  const original = challenge.citations.map((cite) => lineFrom(cite, sourcePath, 4)).find(Boolean);
  const candidate = lineFrom(review.source, candidatePath, 14);
  const observed = challenge.observed?.tools;
  const expected = challenge.expected?.tools;
  if (!original || !candidate || !Number.isSafeInteger(observed) || !Number.isSafeInteger(expected)
      || !Array.isArray(challenge.example) || !challenge.example.length
      || !challenge.example.every((row) => Array.isArray(row) && row.length === 2
        && typeof row[0] === "string" && Number.isSafeInteger(row[1]))) return null;

  return {
    original, candidate, observed, expected,
    input: challenge.example.map(([category, amount]) => `${category} ${amount}`).join(", "),
  };
}

function selectMarketingStage(tops, viewportHeight, scrollY, maxScroll) {
  if (maxScroll > 0 && maxScroll - scrollY <= 2) return "evidence";
  let current = "source";
  for (const [index, top] of tops.entries()) {
    if (top <= viewportHeight * .56) current = stages[index];
  }
  return current;
}

function advanceSpring(spring, target, seconds) {
  const step = Math.min(seconds, .025);
  spring.velocity += ((target - spring.value) * 145 - spring.velocity * 19) * step;
  spring.value += spring.velocity * step;
  if (Math.abs(target - spring.value) < .012 && Math.abs(spring.velocity) < .045) {
    spring.value = target;
    spring.velocity = 0;
    return false;
  }
  return true;
}

const particleCount = (touch) => touch ? 12 : 24;
const clamp = (value, lower, upper) => Math.max(lower, Math.min(value, upper));
const element = (id) => document.getElementById(id);

async function getEvidence() {
  const read = async (path) => {
    const response = await fetch(path, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("Evidence unavailable");
    return response.json();
  };
  const responses = await Promise.all([read("/api/v1/challenge"), read("/api/v1/patch-review")]);
  return readMarketingEvidence(...responses);
}

async function showEvidence() {
  const status = element("rig-status");
  status.textContent = "Loading pinned evidence…";
  try {
    const evidence = await getEvidence();
    if (!evidence) throw new Error("Evidence does not agree");
    const { original, candidate, input, observed, expected } = evidence;
    for (const [id, value] of Object.entries({
      "rig-source": original, "proof-source": original,
      "rig-patch": candidate, "proof-patch": candidate, "proof-input": input,
      "rig-observed": `tools → ${observed}`, "proof-observed": `tools → ${observed}`,
      "rig-expected": `tools → ${expected}`, "proof-expected": `tools → ${expected}`,
    })) element(id).textContent = value;
    status.textContent = "Pinned source and published example loaded.";
    element("flip-face").hidden = false;
    element("rig-face").hidden = false;
  } catch {
    status.textContent = "Pinned evidence is unavailable. Patch Review can still be opened.";
  }
}

function wireMotion(rig, viewport) {
  const stack = element("rig-stack");
  const canvas = element("rig-particles");
  const context = canvas.getContext("2d");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const coarse = window.matchMedia("(pointer: coarse)");
  const pitch = { value: poses.source[0], velocity: 0 };
  const yaw = { value: poses.source[1], velocity: 0 };
  const scatter = { value: 0, velocity: 0 };
  let pull = [0, 0];
  let near = 0;
  let lastTime = null;
  let frame = null;
  let visible = false;
  let usesTouch = coarse.matches;

  function drawParticles(value) {
    if (!context || value <= .01) {
      canvas.hidden = true;
      return;
    }
    canvas.hidden = false;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const density = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(width * density) || canvas.height !== Math.round(height * density)) {
      canvas.width = Math.round(width * density);
      canvas.height = Math.round(height * density);
    }
    context.setTransform(density, 0, 0, density, 0, 0);
    context.clearRect(0, 0, width, height);
    for (let i = 0; i < particleCount(usesTouch); i += 1) {
      const side = i % 2 ? -1 : 1;
      const offset = 7 + (i * 11 % 17) * (1 - value);
      const spread = value * (10 + i * 7 % 19);
      const x = side < 0 ? offset : width - offset;
      const y = height * (.23 + (i * 17 % 58) / 100) + Math.sin(i * 2.37) * spread;
      context.globalAlpha = Math.min(.74, value * (.55 + (i % 4) * .15));
      context.fillStyle = i % 3 === 0 ? "#ff695e" : "#a9b5ff";
      context.fillRect(x, y, i % 4 ? 2 : 3, i % 3 ? 2 : 3);
    }
  }

  function allowed() {
    return visible && !document.hidden && !reduced.matches;
  }

  function schedule() {
    if (frame === null && allowed()) frame = window.requestAnimationFrame(paint);
  }

  function paint(time) {
    frame = null;
    if (!allowed()) return;
    const seconds = lastTime === null ? 1 / 60 : (time - lastTime) / 1000;
    const pose = poses[rig.dataset.visual];
    const movingPitch = advanceSpring(pitch, pose[0] + pull[0], seconds);
    const movingYaw = advanceSpring(yaw, pose[1] + pull[1], seconds);
    const movingScatter = advanceSpring(scatter, near, seconds);
    stack.style.setProperty("--spring-pitch", `${pitch.value}deg`);
    stack.style.setProperty("--spring-yaw", `${yaw.value}deg`);
    drawParticles(clamp(scatter.value, 0, 1));
    lastTime = time;
    if (movingPitch || movingYaw || movingScatter) schedule();
    else lastTime = null;
  }

  function pause() {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    lastTime = null;
    pull = [0, 0];
    near = 0;
    Object.assign(scatter, { value: 0, velocity: 0 });
    Object.assign(pitch, { value: poses[rig.dataset.visual][0], velocity: 0 });
    Object.assign(yaw, { value: poses[rig.dataset.visual][1], velocity: 0 });
    stack.style.removeProperty("--spring-pitch");
    stack.style.removeProperty("--spring-yaw");
    canvas.hidden = true;
  }

  function updateAvailability() {
    if (allowed()) schedule();
    else pause();
  }

  function impulse(event) {
    if (!allowed()) return;
    usesTouch = coarse.matches || event.pointerType === "touch";
    pitch.velocity = -48;
    yaw.velocity = 36;
    scatter.velocity = 10;
    schedule();
  }

  viewport.addEventListener("pointermove", (event) => {
    if (!allowed() || event.pointerType === "touch") return;
    const bounds = viewport.getBoundingClientRect();
    const x = clamp((event.clientX - bounds.left) / bounds.width * 2 - 1, -1, 1);
    const y = clamp((event.clientY - bounds.top) / bounds.height * 2 - 1, -1, 1);
    usesTouch = coarse.matches;
    pull = [-y * 7, x * 9];
    near = .23 + Math.hypot(x, y) * .21;
    schedule();
  }, { passive: true });
  viewport.addEventListener("pointerleave", () => {
    pull = [0, 0];
    near = 0;
    schedule();
  }, { passive: true });
  viewport.addEventListener("click", impulse);
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    updateAvailability();
  });
  observer.observe(viewport);
  document.addEventListener("visibilitychange", updateAvailability);
  reduced.addEventListener("change", updateAvailability);
  return { schedule, impulse };
}

function wireHero() {
  const rig = element("patch-rig");
  const flip = element("flip-face");
  const face = element("rig-face");
  const motion = wireMotion(rig, element("rig-viewport"));
  const steps = Array.from(document.querySelectorAll(".proof-step"));
  let activeStage = null;

  function showStage(stage) {
    if (rig.dataset.visual === stage) return;
    rig.dataset.visual = stage;
    flip.setAttribute("aria-pressed", String(stage === "patch"));
    face.textContent = stage === "evidence" ? "In view · Published example"
      : `Selected face · ${stage === "patch" ? "Candidate" : "Original"}`;
    motion.schedule();
  }

  flip.addEventListener("click", (event) => {
    showStage(rig.dataset.visual === "patch" ? "source" : "patch");
    motion.impulse(event);
  });

  function followScroll() {
    const next = selectMarketingStage(
      steps.map((step) => step.getBoundingClientRect().top),
      window.innerHeight, window.scrollY, document.documentElement.scrollHeight - window.innerHeight,
    );
    if (next === activeStage) return;
    activeStage = next;
    for (const step of steps) step.toggleAttribute("data-active", step.dataset.stage === activeStage);
    showStage(activeStage);
  }

  window.addEventListener("scroll", followScroll, { passive: true });
  window.addEventListener("resize", followScroll);
  followScroll();
}

if (typeof document !== "undefined") {
  wireHero();
  showEvidence();
}
if (typeof module !== "undefined") {
  module.exports = { readMarketingEvidence, selectMarketingStage, advanceSpring, particleCount };
}
