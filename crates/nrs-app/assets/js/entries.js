// @ts-check
import { app, S } from "./state.js";
import { kindTag, storeKindTag } from "./consts.js";
import { textField } from "./forms.js";
import { navigate } from "./router.js";
import { escapeHtml, getJson, pathForEntry, renderError, sendJson, showToast } from "./util.js";

export async function renderEntries() {
  S.currentEntryData = null;
  document.title = "Entries — NRS";
  app.innerHTML = `
    <h1>entries</h1>
    <p class="muted entry-subtitle">Paste an entry URL to ingest it through the anime or music store, or filter to search NRS and both stores.</p>
    <form class="ingest-form">
      ${textField({}, "query", "anime, manga, novel, visual novel, or music URL", "", "url", 'placeholder="https://myanimelist.net/anime/5114 or https://vgmdb.net/album/104418" required')}
      <button class="button primary" type="submit">ingest</button>
      <p class="form-error" hidden></p>
    </form>
    <div class="toolbar">
      <input class="search" type="search" placeholder="filter by title…">
    </div>
    <p class="entry-count">…</p>
    <div class="entry-list"><p class="loading">Loading entries…</p></div>
    <section class="store-hits" hidden>
      <h2>From the stores <span class="count"></span></h2>
      <p class="muted entry-subtitle">What the anime and music stores already hold. Add one to make it an NRS entry.</p>
      <div class="entry-list store-hit-list"></div>
      <p class="dim store-hit-errors" hidden></p>
    </section>
    <section class="store-hits discover-hits" hidden>
      <h2>On AniList <span class="count"></span></h2>
      <p class="muted entry-subtitle">Anime and manga the anime store hasn't fetched yet. Adding one fetches it, then makes it an NRS entry.</p>
      <div class="entry-list discover-list"></div>
    </section>
  `;
  const ingest = app.querySelector(".ingest-form");
  const input = app.querySelector(".search");
  const list = app.querySelector(".entry-list");
  const count = app.querySelector(".entry-count");
  if (!(ingest instanceof HTMLFormElement) || !(input instanceof HTMLInputElement) || !(list instanceof HTMLElement) || !(count instanceof HTMLElement)) return;

  ingest.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = ingest.querySelector("button");
    const error = ingest.querySelector(".form-error");
    if (button instanceof HTMLButtonElement) button.disabled = true;
    if (error instanceof HTMLElement) error.hidden = true;
    try {
      const payload = Object.fromEntries(new FormData(ingest).entries());
      const result = await sendJson("/api/v1/entries/ingest", "POST", payload);
      navigate(pathForEntry(result.id));
    } catch (reason) {
      if (error instanceof HTMLElement) {
        error.hidden = false;
        error.textContent = reason?.message || String(reason);
      }
    } finally {
      if (button instanceof HTMLButtonElement) button.disabled = false;
    }
  });

  async function load() {
    try {
      const query = new URLSearchParams({ limit: "5000" });
      if (input.value.trim()) query.set("q", input.value.trim());
      const data = await getJson(`/api/v1/entries?${query}`);
      count.textContent = `${data.total} of ${data.database_total} entries`;
      list.innerHTML = data.entries.length
        ? data.entries.map(entryRow).join("")
        : `<p class="empty">No matching entries.</p>`;
    } catch (error) {
      renderError(error);
    }
  }
  input.addEventListener("input", () => {
    clearTimeout(S.searchTimer);
    S.searchTimer = setTimeout(() => {
      load();
      loadStoreHits();
    }, 250);
  });

  const hits = app.querySelector(".store-hits");
  const hitList = app.querySelector(".store-hit-list");
  const hitErrors = app.querySelector(".store-hit-errors");
  if (!(hits instanceof HTMLElement) || !(hitList instanceof HTMLElement) || !(hitErrors instanceof HTMLElement)) return;
  const discoverHits = app.querySelector(".discover-hits");
  const discoverList = app.querySelector(".discover-list");
  if (!(discoverHits instanceof HTMLElement) || !(discoverList instanceof HTMLElement)) return;
  let storeSearch = null;
  let discoverSearch = null;
  let hitData = [];
  let discoverData = [];
  S.pageTeardown = () => {
    storeSearch?.abort();
    discoverSearch?.abort();
  };
  // Separate from getJson, which would abort the entry list's request.
  async function loadStoreHits() {
    const q = input.value.trim();
    storeSearch?.abort();
    loadDiscover(q);
    if (q.length < 2) {
      hits.hidden = true;
      return;
    }
    const controller = (storeSearch = new AbortController());
    try {
      const response = await fetch(`/api/v1/stores/search?${new URLSearchParams({ q })}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`);
      hitData = body.results;
      const fresh = hitData.filter((hit) => !hit.entry_id).length;
      hits.querySelector("h2 .count").textContent = `${fresh} not in NRS`;
      hitList.innerHTML = hitData.length ? hitData.map(storeHitRow).join("") : `<p class="empty">Neither store has a match.</p>`;
      hitErrors.hidden = !body.errors.length;
      hitErrors.textContent = body.errors.join("; ");
      hits.hidden = false;
      renderDiscover();
    } catch (error) {
      if (error?.name === "AbortError") return;
      hitList.innerHTML = `<p class="empty">${escapeHtml(error?.message || String(error))}</p>`;
      hits.hidden = false;
    }
  }
  // AniList through the anime store's discover: slower, so it fills in
  // on its own.
  async function loadDiscover(q) {
    discoverSearch?.abort();
    discoverData = [];
    if (q.length < 3) {
      discoverHits.hidden = true;
      return;
    }
    const controller = (discoverSearch = new AbortController());
    try {
      const response = await fetch(`/api/v1/stores/anime/discover?${new URLSearchParams({ q })}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`);
      discoverData = body.candidates;
      renderDiscover();
    } catch (error) {
      if (error?.name === "AbortError") return;
      discoverList.innerHTML = `<p class="empty">${escapeHtml(error?.message || String(error))}</p>`;
      discoverHits.hidden = false;
    }
  }
  // Candidates the store search above doesn't already list.
  function renderDiscover() {
    const listed = new Set(hitData.filter((hit) => hit.store === "anime").map((hit) => hit.store_id));
    const shown = discoverData.map((candidate, index) => [candidate, index]).filter(([candidate]) => !listed.has(candidate.store_id));
    discoverHits.hidden = !discoverData.length;
    discoverHits.querySelector("h2 .count").textContent = `${shown.filter(([candidate]) => !candidate.entry_id).length} not in NRS`;
    discoverList.innerHTML = shown.length
      ? shown.map(([candidate, index]) => candidateRow(candidate, index)).join("")
      : `<p class="empty">Everything AniList found is listed above.</p>`;
  }
  discoverList.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-ingest]") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    const candidate = discoverData[Number(button.dataset.ingest)];
    const id = await ingestCandidate(candidate, button);
    if (id) navigate(pathForEntry(id));
  });
  hitList.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-adopt]") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    const hit = hitData[Number(button.dataset.adopt)];
    button.disabled = true;
    try {
      const result = await sendJson("/api/v1/entries/adopt", "POST", { store: hit.store, store_id: hit.store_id });
      navigate(pathForEntry(result.id));
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      button.disabled = false;
    }
  });

  await load();
}

/**
 * Ingests a discover candidate through the anime or music store (which
 * fetches it from its providers) into an NRS entry; the entry's id, or
 * null after showing why not.
 */
export async function ingestCandidate(candidate, button) {
  button.disabled = true;
  button.textContent = "adding…";
  try {
    return (await sendJson("/api/v1/entries/ingest", "POST", { query: candidate.query })).id;
  } catch (reason) {
    showToast(reason?.message || String(reason), "error");
    button.disabled = false;
    button.textContent = "add";
    return null;
  }
}

/** A discover candidate as an entries-page row (see `storeHitRow`). */
export function candidateRow(candidate, index) {
  return storeHitRow({ ...candidate, store: "anilist" }, index).replace(`data-adopt="${index}"`, `data-ingest="${index}"`);
}

/** A store search result: "in NRS" when bound, else an add button. */
export function storeHitRow(hit, index) {
  const editions = hit.other_editions ? ` · +${hit.other_editions} edition${hit.other_editions === 1 ? "" : "s"}` : "";
  const subtitle = hit.subtitle || editions ? `<span class="hit-subtitle">${escapeHtml((hit.subtitle || "") + editions)}</span>` : "";
  let host = hit.store;
  try {
    if (hit.canonical_url) host = new URL(hit.canonical_url).hostname.replace(/^www\./, "");
  } catch {}
  const source = hit.canonical_url
    ? `<a class="entry-ref" href="${escapeHtml(hit.canonical_url)}" target="_blank" rel="noopener">${escapeHtml(host)} ↗</a>`
    : `<span class="entry-ref">${escapeHtml(host)}</span>`;
  const action = hit.entry_id
    ? `<a class="link-button" href="${pathForEntry(hit.entry_id)}" data-link>in NRS</a>`
    : `<button class="button" type="button" data-adopt="${index}">add</button>`;
  return `<div class="entry-row store-hit${hit.entry_id ? " adopted" : ""}">
    <span class="entry-title">${storeKindTag(hit.kind)}${escapeHtml(hit.title)}${subtitle}</span>
    <span class="hit-actions">${source}${action}</span>
  </div>`;
}

export function entryRow(entry) {
  return `
    <a class="entry-row" href="${pathForEntry(entry.id)}" data-link>
      <span class="entry-title">${kindTag(entry.kind)}${escapeHtml(entry.title)}</span>
      <span class="entry-ref">${escapeHtml(entry.store)}:${escapeHtml(entry.store_id)}</span>
    </a>`;
}
