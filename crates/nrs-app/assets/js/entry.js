// @ts-check
import { bindAnimeSongs } from "./anime-songs.js";
import { bindCreditSuggestions } from "./credit-suggestions.js";
import { app, S } from "./state.js";
import { bindKindSelect, kindSelect, sections } from "./consts.js";
import { refreshEntry } from "./editors.js";
import { bindScore } from "./entry-score.js";
import { impactSections } from "./impacts.js";
import { bindProfileCheck, profileCheckMarkup } from "./profile.js";
import { bindProgress } from "./progress.js";
import { bindRelated, bindTracklist, relationSectionsMarkup } from "./relations.js";
import { bindInlineSplits } from "./split.js";
import { escapeHtml, getJson, renderError } from "./util.js";
import { bindVisualPanel, visualPanelMarkup } from "./visual.js";

/**
 * `quiet` repaints in place after a write (see `refreshEntry`): open
 * groups survive, the scroll position is kept, and errors go back to
 * the caller instead of replacing the page. Impact cards' own
 * "details & edit" panels close again -- except `keepEditorFor`'s,
 * whose editor reopens.
 */
export async function renderEntry(id, { quiet = false, keepEditorFor = null } = {}) {
  const disclosures = quiet ? [...app.querySelectorAll("details[data-disclosure]")] : [];
  const seenDisclosures = new Set(disclosures.map((element) => element.getAttribute("data-disclosure")));
  const openDisclosures = new Set(disclosures.filter((element) => element instanceof HTMLDetailsElement && element.open).map((element) => element.getAttribute("data-disclosure")));
  const scrollY = window.scrollY;
  if (!quiet) app.innerHTML = `<p class="loading">Loading entry…</p>`;
  try {
    const data = await getJson(`/api/v1/entries/${encodeURIComponent(id)}`);
    S.currentEntryData = data;
    document.title = `${data.entry.title} — NRS`;
    app.innerHTML = `
      <a class="back-link" href="/entries" data-link>← all entries</a>
      <header class="entry-header">
        <h1>${escapeHtml(data.entry.title)}${data.title_renamed ? ` <span class="rename-mark" title="renamed in NRS; refreshing from the store keeps this title">renamed</span>` : ""}</h1>
        <p class="muted mono">${kindSelect(data)} ${escapeHtml(data.entry.store)}:${escapeHtml(data.entry.store_id)}</p>
        <div class="header-actions"><button class="button" type="button" data-action="rename-entry">rename…</button><button class="button" type="button" data-action="refresh-title">refresh title</button><button class="button" type="button" data-action="merge-entry">merge into…</button></div>
      </header>
      <section class="page-section progress-panel" data-progress>
        <h2>Progress</h2>
        <p class="loading">Loading progress…</p>
      </section>
      <section class="page-section score-panel" data-score>
        <h2>Score</h2>
        <p class="loading">Scoring…</p>
      </section>
      ${visualPanelMarkup(data)}
      <section class="page-section">
        <h2>Impacts <span class="count">${data.impacts.length}</span></h2>
        <p class="section-lead">What this entry did, why it mattered, and which feeling or craft anchor carried it.</p>
        ${profileCheckMarkup(data.checks)}
        ${data.impacts.length ? impactSections(data.impacts) : `<p class="empty">No impacts yet.</p>`}
        <div class="section-actions"><button class="button primary" type="button" data-action="add-impact">add impact</button></div>
      </section>
      <section class="page-section">
        <h2>Relations <span class="count">${data.relations.length}</span></h2>
        <p class="section-lead">Structure, lineage, credits, and influence. Open only the branch you need.</p>
        ${data.relations.length ? `<div class="relation-sections">${relationSectionsMarkup(data.relations)}</div>` : `<p class="empty">No relations yet.</p>`}
        <div class="related-slot"></div>
        <div class="anime-songs-slot"></div>
        <div class="credit-suggestions-slot"></div>
        <div class="section-actions"><button class="button primary" type="button" data-action="add-relation">add relation</button><button class="button" type="button" data-action="edit-sources">edit sources</button></div>
      </section>`;
    bindKindSelect(data);
    bindProfileCheck(data);
    bindVisualPanel(data);
    bindInlineSplits(data);
    bindTracklist(data);
    bindRelated(data);
    bindAnimeSongs(data);
    bindCreditSuggestions(data);
    bindScore(data, openDisclosures);
    bindProgress(data);
    app.querySelectorAll("details[data-disclosure]").forEach((element) => {
      if (!(element instanceof HTMLDetailsElement)) return;
      const key = element.getAttribute("data-disclosure");
      if (element.classList.contains("card-details")) element.open = key === keepEditorFor;
      else if (seenDisclosures.has(key)) element.open = openDisclosures.has(key);
    });
    if (quiet) window.scrollTo(0, scrollY);
    else app.focus({ preventScroll: true });
  } catch (error) {
    if (quiet) throw error;
    renderError(error);
  }
}
