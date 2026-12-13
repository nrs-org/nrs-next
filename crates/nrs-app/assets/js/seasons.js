// @ts-check
import { app, S } from "./state.js";
import { storeKindTag } from "./consts.js";
import { ingestCandidate } from "./entries.js";
import { progressBar, progressCount, progressPath, progressStatusLabel } from "./progress.js";
import { escapeHtml, getJson, pathForEntry, renderError, sendJson, showToast } from "./util.js";

export const seasonNames = ["winter", "spring", "summer", "fall"];

export function currentSeason(date = new Date()) {
  return `${date.getFullYear()}-${seasonNames[Math.floor(date.getMonth() / 3)]}`;
}

export function shiftSeason(season, by) {
  const [year, name] = season.split("-");
  const index = seasonNames.indexOf(name) + by;
  return `${Number(year) + Math.floor(index / 4)}-${seasonNames[((index % 4) + 4) % 4]}`;
}

export function seasonLabel(season) {
  const [year, name] = season.split("-");
  return `${name} ${year}`;
}

/**
 * A season's anime from AniList (the anime store's discover), most
 * popular first, each marked in NRS or addable in place.
 */
export async function renderSeasons() {
  S.currentEntryData = null;
  const asked = new URLSearchParams(location.search).get("season") || "";
  const season = /^\d{4}-(winter|spring|summer|fall)$/.test(asked) ? asked : currentSeason();
  const hideKey = "nrs.seasons.hideAdopted";
  let hideAdopted = false;
  try {
    hideAdopted = localStorage.getItem(hideKey) === "1";
  } catch {}
  document.title = `${seasonLabel(season)} — NRS`;
  const link = (target, label) => `<a class="button" href="/seasons?season=${target}" data-link>${label}</a>`;
  app.innerHTML = `
    <h1>seasons</h1>
    <p class="muted entry-subtitle">A season's anime on AniList, most popular first. Adding one fetches it into the anime store and makes it an NRS entry.</p>
    <div class="toolbar season-bar">
      ${link(shiftSeason(season, -1), `‹ ${seasonLabel(shiftSeason(season, -1))}`)}
      <h2 class="season-name">${escapeHtml(seasonLabel(season))}</h2>
      ${link(shiftSeason(season, 1), `${seasonLabel(shiftSeason(season, 1))} ›`)}
      ${season === currentSeason() ? "" : link(currentSeason(), "now")}
      <label class="season-toggle"><input type="checkbox" class="hide-adopted" ${hideAdopted ? "checked" : ""}> hide entries in NRS</label>
    </div>
    <p class="entry-count">…</p>
    <div class="season-groups"><p class="loading">Loading ${escapeHtml(seasonLabel(season))}…</p></div>
    <div class="section-actions"><button class="button season-more" type="button" hidden>load more</button></div>
  `;
  const grid = app.querySelector(".season-groups");
  const count = app.querySelector(".entry-count");
  const more = app.querySelector(".season-more");
  const toggle = app.querySelector(".hide-adopted");
  if (!(grid instanceof HTMLElement) || !(count instanceof HTMLElement) || !(more instanceof HTMLButtonElement) || !(toggle instanceof HTMLInputElement)) return;
  const shows = [];
  let nextPage = 1;
  // Progress by entry ID, for the in-NRS cards. A plain fetch: `getJson`
  // would abort the season request it runs beside.
  const progress = new Map();
  const progressLoaded = fetch("/api/v1/progress")
    .then((response) => (response.ok ? response.json() : { items: [] }))
    .then(({ items }) => items.forEach((item) => progress.set(item.entry.id, item.progress)))
    .catch(() => {});

  // Two groups, popularity order kept within each: what's already in
  // NRS, then what isn't (where "add" moves a show up).
  const paint = () => {
    const indexed = shows.map((show, index) => [show, index]);
    const inNrs = indexed.filter(([show]) => show.entry_id);
    const notInNrs = indexed.filter(([show]) => !show.entry_id);
    count.textContent = `${shows.length}${nextPage ? "+" : ""} shows · ${inNrs.length} in NRS`;
    const group = (title, items, empty) => `<section class="season-group">
        <h3 class="subsection-title">${title} <span class="count">${items.length}</span></h3>
        ${items.length ? `<div class="season-grid">${items.map(([show, index]) => seasonCard(show, index, progress.get(show.entry_id))).join("")}</div>` : `<p class="empty">${empty}</p>`}
      </section>`;
    grid.innerHTML = shows.length
      ? [
          hideAdopted ? "" : group("In NRS", inNrs, "None of these are in NRS yet."),
          group("Not in NRS", notInNrs, "Every show loaded so far is in NRS."),
        ].join("")
      : `<p class="empty">AniList lists nothing for this season.</p>`;
    more.hidden = !nextPage;
  };
  async function loadPage() {
    more.disabled = true;
    try {
      const data = await getJson(`/api/v1/stores/anime/discover?${new URLSearchParams({ season, page: String(nextPage), limit: "50" })}`);
      shows.push(...data.candidates);
      nextPage = data.next_page;
      paint();
    } catch (error) {
      renderError(error);
    } finally {
      more.disabled = false;
    }
  }
  more.addEventListener("click", loadPage);
  toggle.addEventListener("change", () => {
    hideAdopted = toggle.checked;
    try {
      localStorage.setItem(hideKey, hideAdopted ? "1" : "0");
    } catch {}
    paint();
  });
  grid.addEventListener("click", async (event) => {
    const step = event.target instanceof Element ? event.target.closest("[data-season-step]") : null;
    if (step instanceof HTMLButtonElement) {
      const show = shows[Number(step.dataset.seasonStep)];
      step.disabled = true;
      try {
        const next = (await sendJson(progressPath(show.entry_id, "/step"), "POST", { by: 1 })).progress;
        progress.set(show.entry_id, next);
        paint();
      } catch (reason) {
        showToast(reason?.message || String(reason), "error");
        step.disabled = false;
      }
      return;
    }
    const button = event.target instanceof Element ? event.target.closest("[data-ingest]") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    const show = shows[Number(button.dataset.ingest)];
    const id = await ingestCandidate(show, button);
    if (!id) return;
    show.entry_id = id;
    showToast(`Added ${show.title}`);
    paint();
  });
  await Promise.all([loadPage(), progressLoaded]);
  paint();
}

// An in-NRS show's progress: where it stands, and +1 while it's open.
export function seasonProgress(progress, index) {
  if (!progress) return `<p class="season-progress dim">not tracked</p>`;
  const open = !["completed", "dropped"].includes(progress.status);
  return `<div class="season-progress" data-status="${escapeHtml(progress.status)}">
      <span class="season-progress-status">${escapeHtml(progressStatusLabel(progress.status, "anime"))}</span>
      <span class="mono muted">${escapeHtml(progressCount(progress))}</span>
      ${open ? `<button class="button" type="button" data-season-step="${index}" aria-label="one more episode">+1</button>` : ""}
      ${progressBar(progress)}
    </div>`;
}

export function seasonCard(show, index, progress) {
  const cover = show.cover_url
    ? `<img class="season-cover" src="${escapeHtml(show.cover_url)}" alt="" loading="lazy">`
    : `<div class="season-cover"></div>`;
  const action = show.entry_id
    ? `<a class="link-button" href="${pathForEntry(show.entry_id)}" data-link>in NRS</a>`
    : `<button class="button" type="button" data-ingest="${index}">add</button>`;
  return `<article class="season-card${show.entry_id ? " adopted" : ""}">
    ${cover}
    <div class="season-copy">
      <a class="season-title" href="${escapeHtml(show.canonical_url || show.query)}" target="_blank" rel="noopener">${escapeHtml(show.title)}</a>
      ${show.subtitle ? `<p class="hit-subtitle">${escapeHtml(show.subtitle)}</p>` : ""}
      ${show.entry_id ? seasonProgress(progress, index) : ""}
      <div class="season-action">${storeKindTag(show.kind)}${action}</div>
    </div>
  </article>`;
}

// ---------------------------------------------------------------
// Lists: MyAnimeList / AniList login and the progress export.
// ---------------------------------------------------------------
