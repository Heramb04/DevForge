"use strict";

const appNavigation = (() => {
  const panels = ["overview", "review", "evidence"].map((id) => document.getElementById(id));
  const [, review] = panels;
  const skip = document.getElementById("app-skip");
  const links = document.querySelectorAll(".app-nav a[data-app-link]");
  let waitingForLine = null;

  function fragmentId() {
    try {
      return decodeURIComponent(window.location.hash.slice(1));
    } catch {
      return "";
    }
  }

  function reveal(target) {
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
  }

  function showDestination() {
    const id = fragmentId();
    const target = id && document.getElementById(id);
    const panel = panels.find((section) => target && section.contains(target)) || review;
    for (const section of panels) section.hidden = section !== panel;
    for (const link of links) {
      if (link.hash === "#" + panel.id) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    skip.setAttribute("href", "#" + panel.getAttribute("aria-labelledby"));
    if (target && panel.contains(target)) reveal(target);

    // Candidate line buttons are added when the pinned review finishes loading.
    waitingForLine = /^patch-line-[0-9]+$/.test(id) && !target
      ? { id, focused: document.activeElement } : null;
  }

  function reviewReady() {
    const pending = waitingForLine;
    waitingForLine = null;
    if (!pending || review.hidden || fragmentId() !== pending.id
        || document.activeElement !== pending.focused) return;
    const target = document.getElementById(pending.id);
    if (target && review.contains(target)) reveal(target);
  }

  window.addEventListener("hashchange", showDestination);
  showDestination();
  return { reviewReady };
})();
