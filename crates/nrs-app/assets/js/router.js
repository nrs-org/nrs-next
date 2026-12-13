// @ts-check
import { S } from "./state.js";
import { renderEntries } from "./entries.js";
import { renderEntry } from "./entry.js";
import { renderLists } from "./lists.js";
import { renderCalibrate, renderKfeat, renderPalette, renderReview } from "./pages-misc.js";
import { renderProgress } from "./progress.js";
import { renderScores } from "./scores.js";
import { renderSeasons } from "./seasons.js";

export function navigate(url) {
  history.pushState(null, "", url);
  route();
}


export function setActiveNav() {
  const segment = location.pathname.split("/")[1];
  const active = ["palette", "calibrate", "kfeat", "review", "entries", "seasons", "progress", "lists"].includes(segment)
    ? segment
    : "scores";
  document.querySelectorAll("a[data-nav]").forEach((anchor) => {
    const on = anchor.getAttribute("data-nav") === active;
    anchor.classList.toggle("menu-active", on);
    if (on) anchor.setAttribute("aria-current", "page");
    else anchor.removeAttribute("aria-current");
  });
}


export function route() {
  S.routeVersion++;
  S.pageTeardown?.();
  S.pageTeardown = null;
  S.pageKeys = null;
  clearTimeout(S.searchTimer);
  S.requestController.abort();
  setActiveNav();
  const match = location.pathname.match(/^\/entries\/([^/]+)\/?$/);
  if (match) {
    renderEntry(decodeURIComponent(match[1]));
  } else if (/^\/entries\/?$/.test(location.pathname)) {
    renderEntries();
  } else if (/^\/seasons\/?$/.test(location.pathname)) {
    renderSeasons();
  } else if (/^\/progress\/?$/.test(location.pathname)) {
    renderProgress();
  } else if (/^\/lists\/?$/.test(location.pathname)) {
    renderLists();
  } else if (/^\/palette\/?$/.test(location.pathname)) {
    renderPalette();
  } else if (/^\/calibrate\/?$/.test(location.pathname)) {
    renderCalibrate();
  } else if (/^\/kfeat\/?$/.test(location.pathname)) {
    renderKfeat();
  } else if (/^\/review\/?$/.test(location.pathname)) {
    renderReview();
  } else {
    renderScores();
  }
}
