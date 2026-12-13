// @ts-check
import { app, S } from "./state.js";
import { entryKinds, kindTag } from "./consts.js";
import { selectField, textField } from "./forms.js";
import { ruleLabel } from "./profile.js";
import { navigate } from "./router.js";
import { escapeHtml, getJson, pathForEntry, sendJson, showToast } from "./util.js";

export const SCORE_PAGE_SIZE = 100;
/** How negatives combine (`nrs_core::SignMode`). */
export const signModes = {
  split: "split: a negative costs its full value",
  signed: "signed: a negative cancels against positives",
};

export function deltaMarkup(delta) {
  if (delta == null) return `<span class="dim">new</span>`;
  if (delta > 0) return `<span class="delta-up">▲${delta}</span>`;
  if (delta < 0) return `<span class="delta-down">▼${-delta}</span>`;
  return `<span class="dim">–</span>`;
}

/** `(+3)`-style overall Δ, shown beside the filtered one. */
export function overallDelta(delta) {
  if (delta == null) return "new";
  return delta > 0 ? `+${delta}` : delta < 0 ? `−${-delta}` : "0";
}

/**
 * `filtered`: the view is narrowed by a filter, so rank and Δ are shown
 * among the matches (1..N) with the overall figures beside them.
 */
export function scoreRow(row, comparing, filtered, peak) {
  const rank = filtered ? `${row.filtered_rank}<small>(${row.rank})</small>` : row.rank;
  const delta = filtered
    ? `${deltaMarkup(row.filtered_delta)}<small>(${overallDelta(row.delta)})</small>`
    : deltaMarkup(row.delta);
  return `<tr data-id="${escapeHtml(row.id)}" data-kind="${escapeHtml(row.kind)}">
    <td class="col-rank">${rank}</td>
    ${comparing ? `<td class="col-delta">${delta}</td>` : ""}
    <td class="col-title"><a href="${pathForEntry(row.id)}" data-link>${escapeHtml(row.title || row.id)}</a>${row.issues.length ? ` <span class="issue-badge" title="${escapeHtml(row.issues.map(ruleLabel).join(" · "))}">${row.issues.length}</span>` : ""}</td>
    <td class="col-type">${kindTag(row.kind)}</td>
    <td class="col-store">${escapeHtml(row.store)}</td>
    <td class="col-value"><span class="meter" aria-hidden="true"><i style="width:${peak > 0 ? Math.max(0, Math.min(100, (row.value / peak) * 100)).toFixed(1) : 0}%"></i></span><span class="num">${Number(row.value).toFixed(4)}</span></td>
  </tr>`;
}

/**
 * The ranking, paged: rows arrive SCORE_PAGE_SIZE at a time as the
 * end of the table scrolls into view. Sorting and filtering happen on
 * the server against a cached ranking, so they only refetch the first
 * page. A rerun with new parameters compares ranks against the run
 * before it.
 */
export async function renderScores() {
  S.currentEntryData = null;
  document.title = "Scores — NRS";
  const params = new URLSearchParams(location.search);
  const view = {
    sort: params.get("sort") || "value",
    dir: params.get("dir") || "desc",
    q: params.get("q") || "",
    shared: params.get("shared") || "",
    length: params.get("length") || "",
    sign: params.get("sign") || "",
    cmp_gen: params.get("cmp_gen") || "",
    cmp_shared: params.get("cmp_shared") || "",
    cmp_length: params.get("cmp_length") || "",
    cmp_sign: params.get("cmp_sign") || "",
  };
  const comparing = Boolean(view.cmp_gen || view.cmp_shared || view.cmp_length || view.cmp_sign);
  const compareLabel = [
    view.cmp_gen ? `version ${view.cmp_gen}` : "",
    view.cmp_shared ? `λ ${view.cmp_shared}` : "",
    view.cmp_length ? `L ${view.cmp_length} days` : "",
    view.cmp_sign ? `${view.cmp_sign} negatives` : "",
  ].filter(Boolean).join(" · ");
  const columns = [
    ["rank", "#", "value"],
    ...(comparing ? [["delta", "Δ", "delta"]] : []),
    ["title", "title", "title"],
    ["type", "type", "type"],
    ["store", "store", "id"],
    ["value", "V (raw)", "value"],
  ];
  app.innerHTML = `
    <h1>scores</h1>
    <p class="muted">Uncalibrated V (nested pooling over <a href="/kfeat">K</a>) -- not a public score yet.</p>
    <form class="score-controls">
      ${textField(view, "shared", "time: shared λ (1 = ignore dates)", "", "number", 'min="0" max="1" step="0.05"')}
      ${textField(view, "length", "time: length L (days)", "", "number", 'min="1" step="1"')}
      ${selectField(view, "sign", "negatives", [["", "default"], ...Object.entries(signModes)])}
      <button class="button primary" type="submit">rerun</button>
      <button class="button" type="button" data-save-time>save as default</button>
    </form>
    <div class="ledger-meta">
      <span class="score-count">Calculating…</span>
      ${comparing ? `<span class="compare-note">Δ vs ${escapeHtml(compareLabel)} <button class="edit-link" type="button" data-clear-compare>clear</button></span>` : `<span class="compare-note" hidden><button class="edit-link" type="button" data-start-compare>compare with the previous version</button></span>`}
      <a class="csv-link">download csv</a>
    </div>
    <div class="toolbar score-toolbar">
      <input class="search" type="search" placeholder="filter… try  type:anime v>10  ( / )" value="${escapeHtml(view.q)}" spellcheck="false" autocomplete="off">
      <details class="filter-help"><summary>syntax</summary><div class="filter-help-body">
        <p>Space-separated terms; every one must match. A leading <code>-</code> negates any term.</p>
        <dl>
          <dt><code>word</code> <code>"a phrase"</code></dt><dd>title, id, or store contains it</dd>
          <dt><code>type:anime</code></dt><dd>${Object.keys(entryKinds).join(", ")}, or <code>music</code> for album + track + artist — several mean any of them (click a chip; shift-click excludes)</dd>
          <dt><code>store:mal</code></dt><dd>store contains it</dd>
          <dt><code>v>10</code> <code>rank<=100</code></dt><dd>compare with <code>&gt; &gt;= &lt; &lt;= =</code></dd>
          <dt><code>delta>=5</code> <code>is:up</code> <code>is:down</code> <code>is:moved</code></dt><dd>rank changes since the compared run (after an edit or a rerun)</dd>
          <dt><code>is:incomplete</code> <code>issue:writing</code></dt><dd>entries missing a profile impact or breaking another check; <code>issue:</code> matches part of a rule name</dd>
        </dl>
      </div></details>
    </div>
    <div class="kind-chips" aria-label="filter by type"></div>
    <p class="filter-warnings" hidden></p>
    <div class="score-table-wrap">
      <table class="score-table">
        <thead><tr>${columns.map(([key, label, sort]) => `<th class="col-${key}">${sort && key !== "rank" ? `<button class="sort-button" type="button" data-sort="${sort}">${label}</button>` : label}</th>`).join("")}</tr></thead>
        <tbody></tbody>
      </table>
      <div class="score-sentinel"></div>
    </div>
    <p class="key-hint dim">j / k to move · enter to open · / to filter</p>`;
  const controls = app.querySelector(".score-controls");
  const count = app.querySelector(".score-count");
  const csv = app.querySelector(".csv-link");
  const search = app.querySelector(".search");
  const table = app.querySelector(".score-table");
  const tbody = app.querySelector(".score-table tbody");
  const sentinel = app.querySelector(".score-sentinel");
  const chips = app.querySelector(".kind-chips");
  const warnings = app.querySelector(".filter-warnings");
  if (!(controls instanceof HTMLFormElement) || !(count instanceof HTMLElement) || !(csv instanceof HTMLAnchorElement) || !(search instanceof HTMLInputElement) || !(table instanceof HTMLElement) || !(tbody instanceof HTMLElement) || !(sentinel instanceof HTMLElement) || !(chips instanceof HTMLElement) || !(warnings instanceof HTMLElement)) return;

  const defaults = { sort: "value", dir: "desc" };
  const query = (extra = {}) => new URLSearchParams(Object.entries({ ...view, ...extra }).filter(([, value]) => value !== ""));
  // The address bar only carries what differs from the defaults.
  const pageUrl = (extra = {}) => `/?${new URLSearchParams([...query(extra)].filter(([key, value]) => defaults[key] !== value))}`.replace(/\?$/, "");
  let token = 0;
  let loaded = 0;
  let peak = 0;
  let total = Infinity;
  let loading = false;
  let selected = -1;

  const syncView = () => {
    history.replaceState(null, "", pageUrl());
    const { cmp_gen, cmp_shared, cmp_length, cmp_sign, ...exported } = view;
    csv.href = `/api/v1/scores.csv?${new URLSearchParams(Object.entries(exported).filter(([, value]) => value !== ""))}`;
    app.querySelectorAll(".sort-button").forEach((button) => {
      const active = button.getAttribute("data-sort") === view.sort;
      button.textContent = button.textContent.replace(/ [↓↑]$/, "") + (active ? (view.dir === "desc" ? " ↓" : " ↑") : "");
      button.closest("th")?.setAttribute("aria-sort", active ? (view.dir === "desc" ? "descending" : "ascending") : "none");
    });
  };

  const nearViewport = () => sentinel.getBoundingClientRect().top < window.innerHeight + 800;

  async function loadMore() {
    if (loading || loaded >= total) return;
    loading = true;
    const mine = token;
    if (!loaded) sentinel.innerHTML = `<p class="loading">Calculating scores…</p>`;
    try {
      const page = await getJson(`/api/v1/scores?${query({ offset: String(loaded), limit: String(SCORE_PAGE_SIZE) })}`);
      if (mine !== token) return;
      total = page.total;
      peak = Math.max(peak, ...page.rows.map((row) => Number(row.value) || 0));
      loaded += page.rows.length;
      const filtered = page.total < page.database_total;
      table.classList.toggle("filtered", filtered);
      tbody.insertAdjacentHTML("beforeend", page.rows.map((row) => scoreRow(row, comparing, filtered, peak)).join(""));
      if (page.offset === 0) {
        paintFilters(page);
        noteGeneration(page);
        effective = { ...page.time, sign: page.sign };
        stored = { ...page.stored_time, sign: page.stored_sign };
        const sharedInput = controls.elements.namedItem("shared");
        const lengthInput = controls.elements.namedItem("length");
        const signInput = controls.elements.namedItem("sign");
        if (sharedInput instanceof HTMLInputElement) sharedInput.placeholder = String(stored.shared);
        if (lengthInput instanceof HTMLInputElement) lengthInput.placeholder = String(stored.length_days);
        if (signInput instanceof HTMLSelectElement) signInput.options[0].textContent = `default (${stored.sign})`;
      }
      count.textContent = total === page.database_total ? `${total} entries` : `${total} of ${page.database_total} entries`;
      sentinel.innerHTML = loaded < total ? `<p class="loading">Loading more…</p>` : total ? "" : `<p class="empty">No matching entries.</p>`;
    } catch (error) {
      if (error?.name === "AbortError" || mine !== token) return;
      sentinel.innerHTML = `<p class="error">${escapeHtml(error?.message || error)}</p>`;
      total = loaded;
    } finally {
      if (mine === token) loading = false;
    }
    // A page shorter than the viewport leaves the sentinel in view, and
    // the observer only fires on changes.
    if (mine === token && nearViewport()) loadMore();
  }

  // Chips edit the query text itself, so the search box and URL stay
  // the single description of what's shown.
  let kinds = [];
  const statusTerms = [["is:moved", "moved"], ["is:up", "up"], ["is:down", "down"]];
  const termsOf = (q) => q.split(/\s+/).filter(Boolean);
  function paintFilters(page) {
    kinds = page.kinds;
    const present = new Set(termsOf(view.q));
    chips.innerHTML = kinds.map(({ kind, count, state }) => `<button class="kind-chip" type="button" data-kind="${escapeHtml(kind)}" data-state="${state || ""}" ${count || state ? "" : "disabled"} title="click: only ${escapeHtml(entryKinds[kind] || kind)} · shift-click: hide it">${escapeHtml(entryKinds[kind] || kind)}<small>${count}</small></button>`).join("")
      + (comparing ? `<span class="chip-divider"></span>${statusTerms.map(([term, label]) => `<button class="status-chip" type="button" data-term="${term}" data-state="${present.has(term) ? "include" : ""}">${label}</button>`).join("")}` : "")
      + (page.incomplete || present.has("is:incomplete") ? `<span class="chip-divider"></span><button class="status-chip incomplete-chip" type="button" data-term="is:incomplete" data-state="${present.has("is:incomplete") ? "include" : ""}" title="entries missing profile impacts or breaking another check">incomplete<small>${page.incomplete}</small></button>` : "");
    warnings.hidden = !page.warnings.length;
    warnings.textContent = page.warnings.join(" · ");
  }
  // The time and sign settings the current ranking used, and the stored
  // defaults.
  let effective = null;
  let stored = null;
  // The last ranking version this tab saw, so an edit made elsewhere
  // (an impact, a relation, K) can be compared against what it replaced.
  const GENERATION_KEY = "nrs.scores.generation";
  let previousGeneration = null;
  function noteGeneration(page) {
    let seen = null;
    try {
      seen = sessionStorage.getItem(GENERATION_KEY);
      sessionStorage.setItem(GENERATION_KEY, String(page.generation));
    } catch {}
    const note = app.querySelector(".compare-note");
    if (comparing) {
      if (!page.comparing && note) note.textContent = `version ${view.cmp_gen} is no longer cached -- nothing to compare against`;
      return;
    }
    if (seen !== null && seen !== String(page.generation) && note instanceof HTMLElement) {
      previousGeneration = seen;
      note.hidden = false;
    }
  }
  function setQuery(q) {
    clearTimeout(S.searchTimer);
    view.q = q.trim();
    // Rewriting the box mid-typing would eat a just-typed space.
    if (document.activeElement !== search) search.value = view.q;
    reload();
  }
  chips.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    if (!(target instanceof HTMLButtonElement)) return;
    const terms = termsOf(view.q);
    const term = target.getAttribute("data-term");
    if (term) {
      setQuery((terms.includes(term) ? terms.filter((item) => item !== term) : [...terms, term]).join(" "));
      return;
    }
    const info = kinds.find((item) => item.kind === target.getAttribute("data-kind"));
    if (!info) return;
    const wanted = event.shiftKey ? "exclude" : "include";
    const kept = terms.filter((item) => !info.terms.includes(item));
    if (info.state !== wanted) kept.push(`${wanted === "exclude" ? "-" : ""}type:${info.kind}`);
    setQuery(kept.join(" "));
  });

  function reload() {
    token++;
    loading = false;
    loaded = 0;
    peak = 0;
    total = Infinity;
    selected = -1;
    tbody.innerHTML = "";
    syncView();
    loadMore();
  }

  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) loadMore();
  }, { rootMargin: "800px 0px" });
  observer.observe(sentinel);
  S.pageTeardown = () => observer.disconnect();

  app.querySelector("thead")?.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest(".sort-button") : null;
    if (!(button instanceof HTMLElement)) return;
    const column = button.getAttribute("data-sort") || "value";
    view.dir = view.sort === column && view.dir === "desc" ? "asc" : "desc";
    view.sort = column;
    reload();
  });

  search.addEventListener("input", () => {
    clearTimeout(S.searchTimer);
    S.searchTimer = setTimeout(() => setQuery(search.value), 250);
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") setQuery(search.value);
  });

  app.querySelector("[data-clear-compare]")?.addEventListener("click", () => {
    navigate(pageUrl({ cmp_gen: "" }));
  });
  app.querySelector("[data-start-compare]")?.addEventListener("click", () => {
    if (previousGeneration !== null) navigate(pageUrl({ cmp_gen: previousGeneration }));
  });

  const settingInputs = () => {
    const form = new FormData(controls);
    return { shared: String(form.get("shared") || "").trim(), length: String(form.get("length") || "").trim(), sign: String(form.get("sign") || "") };
  };
  controls.addEventListener("submit", (event) => {
    event.preventDefault();
    const { shared, length, sign } = settingInputs();
    const before = effective;
    const next = { shared: shared === "" ? stored?.shared : Number(shared), length: length === "" ? stored?.length_days : Number(length), sign: sign || stored?.sign };
    const changed = before && (next.shared !== before.shared || next.length !== before.length_days || next.sign !== before.sign);
    // Compare against the run being replaced, so Δ answers "what did
    // this change do?".
    navigate(pageUrl({ shared, length, sign, cmp_gen: "", ...(changed ? { cmp_shared: String(before.shared), cmp_length: String(before.length_days), cmp_sign: before.sign } : { cmp_shared: "", cmp_length: "", cmp_sign: "" }) }));
  });
  app.querySelector("[data-save-time]")?.addEventListener("click", async () => {
    if (!effective) return;
    const { shared, length, sign } = settingInputs();
    const payload = { shared: shared === "" ? effective.shared : Number(shared), length_days: length === "" ? effective.length_days : Number(length) };
    const nextSign = sign || effective.sign;
    try {
      await sendJson("/api/v1/calibration/time", "PUT", payload);
      if (nextSign !== stored?.sign) await sendJson("/api/v1/calibration/sign", "PUT", { sign: nextSign });
      showToast(`saved: λ ${payload.shared} · L ${payload.length_days} days · ${nextSign} negatives`);
      navigate(pageUrl({ shared: "", length: "", sign: "" }));
    } catch (error) {
      showToast(error?.message || String(error), "error");
    }
  });

  const select = (index) => {
    const rows = tbody.querySelectorAll("tr");
    if (!rows.length) return;
    rows[selected]?.classList.remove("selected");
    selected = Math.max(0, Math.min(rows.length - 1, index));
    rows[selected].classList.add("selected");
    rows[selected].scrollIntoView({ block: "nearest" });
  };
  S.pageKeys = (event, typing) => {
    if (typing) {
      if (event.key === "Escape" && event.target === search) search.blur();
      return;
    }
    if (event.key === "/") {
      event.preventDefault();
      search.focus();
      search.select();
    } else if (event.key === "j") {
      select(selected + 1);
    } else if (event.key === "k") {
      select(selected - 1);
    } else if (event.key === "Enter" && selected >= 0) {
      const id = tbody.querySelectorAll("tr")[selected]?.getAttribute("data-id");
      if (id) navigate(pathForEntry(id));
    }
  };

  syncView();
  await loadMore();
}
