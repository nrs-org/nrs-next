// @ts-check
import { bindAllAnimeSongs } from "./anime-songs.js";
import { bindAllCreditSuggestions } from "./credit-suggestions.js";
import { app, S } from "./state.js";
import { anchors } from "./consts.js";
import { escapeHtml, getJson, pathForEntry, renderError, sendJson, showToast } from "./util.js";

export async function renderPalette() {
  S.currentEntryData = null;
  document.title = "Palette — NRS";
  app.innerHTML = `<h1>palette</h1><p class="muted">A provisional geometry prior -- not fitted psychology, and not active in the score view yet.</p><p class="loading">Loading palette…</p>`;
  try {
    const data = await getJson("/api/v1/palette");
    const cellValues = new Map(data.cells.map((cell) => [`${cell.row}\u0000${cell.column}`, cell.value]));
    app.innerHTML = `
      <h1>palette</h1>
      <p class="muted">A provisional geometry prior -- not fitted psychology, and not active in the score view yet.</p>
      <section class="page-section"><h2>Anchors</h2>
        <div class="data-table-wrap"><table class="data-table"><thead><tr><th>id</th><th>label</th><th>family</th></tr></thead><tbody>
          ${data.anchors.map((anchor) => `<tr><td class="mono brass">${escapeHtml(anchor.id)}</td><td>${escapeHtml(anchor.label)}</td><td class="muted">${escapeHtml(anchor.family || "—")}</td></tr>`).join("")}
        </tbody></table></div>
      </section>
      <section class="page-section"><h2>Feature similarity heatmap</h2><p class="muted section-copy">Brighter cells mean more double-counting. Hover a cell for the exact value.</p>
        <div class="heatmap-wrap"><table class="heatmap"><thead><tr><th></th>${data.anchors.map((anchor) => `<th title="${escapeHtml(anchor.label)}">${escapeHtml(anchor.id)}</th>`).join("")}</tr></thead><tbody>
          ${data.anchors.map((row) => `<tr><th title="${escapeHtml(row.label)}">${escapeHtml(row.id)}</th>${data.anchors.map((column) => { const value = Number(cellValues.get(`${row.id}\u0000${column.id}`) || 0); return `<td title="${escapeHtml(row.label)} × ${escapeHtml(column.label)} = ${value.toFixed(3)}" style="--cell:${Math.round((.08 + .84 * Math.max(0, Math.min(1, value))) * 100)}%">${value.toFixed(2)}</td>`; }).join("")}</tr>`).join("")}
        </tbody></table></div>
      </section>`;
  } catch (error) {
    renderError(error);
  }
}

export async function renderCalibrate() {
  S.currentEntryData = null;
  document.title = "Calibrate — NRS";
  app.innerHTML = `<h1>calibrate</h1><div id="calibration-pair"><p class="loading">Choosing a pair…</p></div>`;
  const target = app.querySelector("#calibration-pair");
  if (!(target instanceof HTMLElement)) return;
  const paint = (pair) => {
    target.innerHTML = `<p class="calibration-prompt">Which of these do you actually think is better?</p><div class="calibration-options">
      ${[pair.left, pair.right].map((option, index) => `<button class="calibration-option" type="button" data-index="${index}"><strong>${escapeHtml(option.title)}</strong><span>current V: ${Number(option.value).toFixed(3)}</span></button>`).join("")}
    </div>`;
    target.querySelectorAll(".calibration-option").forEach((button) => button.addEventListener("click", async () => {
      const winner = Number(button.getAttribute("data-index")) === 0 ? pair.left : pair.right;
      const loser = winner === pair.left ? pair.right : pair.left;
      target.classList.add("busy");
      try {
        const next = await sendJson("/api/v1/calibration/pair", "POST", { winner: winner.id, loser: loser.id });
        paint(next);
        showToast("Preference recorded");
      } catch (error) {
        showToast(error?.message || String(error), "error");
      } finally {
        target.classList.remove("busy");
      }
    }));
  };
  try {
    paint(await getJson("/api/v1/calibration/pair"));
  } catch (error) {
    renderError(error);
  }
}

export async function renderKfeat() {
  S.currentEntryData = null;
  document.title = "K — NRS";
  const intro = `<h1>K</h1><p class="muted">Pooling exponents. An anchor's own exponent <var>w</var> sets how repeats grow (<var>n</var> equal hits score like <var>n<sup>w</sup></var>; 1 = they simply add). A pair's exponent is where the two pool together: 1 = independent (they add), equal to both anchors' <var>w</var> = one box. Scoring merges pairs tightest-first, so only the hierarchy matters.</p>`;
  app.innerHTML = `${intro}<p class="loading">Loading K…</p>`;
  const row = (pair) => `<form class="kfeat-row"><span>${pair.a === pair.b ? escapeHtml(pair.a) : `${escapeHtml(pair.a)} ↔ ${escapeHtml(pair.b)}`}</span><input type="hidden" name="a" value="${escapeHtml(pair.a)}"><input type="hidden" name="b" value="${escapeHtml(pair.b)}"><input type="number" name="value" min="0.01" max="1" step="0.05" value="${escapeHtml(pair.value)}"><button type="submit">save</button></form>`;
  try {
    const data = await getJson("/api/v1/calibration/kfeat");
    const corrections = data.corrections.length
      ? `<h2>implied by the hierarchy</h2><p class="muted">These pairs already pool tighter than written, through a chain of tighter links. Scoring uses the tighter value; loosen a link in the chain to undo it.</p><ul class="kfeat-corrections">${data.corrections.map((c) => `<li>${escapeHtml(c.a)} ↔ ${escapeHtml(c.b)}: ${escapeHtml(c.from)} → <strong>${escapeHtml(c.to)}</strong> <span class="dim">via ${c.via.map(escapeHtml).join(" → ")}</span></li>`).join("")}</ul>`
      : "";
    app.innerHTML = `${intro}
      <h2>anchor exponents</h2><div class="kfeat-list">${data.exponents.map(row).join("")}</div>
      ${corrections}
      <h2>pair exponents</h2><div class="kfeat-list">${data.pairs.map(row).join("")}</div>`;
    app.querySelectorAll(".kfeat-row").forEach((form) => form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!(form instanceof HTMLFormElement)) return;
      const payload = Object.fromEntries(new FormData(form).entries());
      payload.value = Number(payload.value);
      try {
        await sendJson("/api/v1/calibration/kfeat", "PUT", payload);
        showToast(payload.a === payload.b ? `${payload.a} saved` : `${payload.a} ↔ ${payload.b} saved`);
        renderKfeat();
      } catch (error) {
        showToast(error?.message || String(error), "error");
      }
    }));
  } catch (error) {
    renderError(error);
  }
}

export async function renderReview() {
  S.currentEntryData = null;
  document.title = "Review — NRS";
  app.innerHTML = `<h1>review</h1><p class="muted">Entries with something left to confirm.</p><p class="loading">Loading review queue…</p>`;
  try {
    const data = await getJson("/api/v1/review");
    app.innerHTML = `<h1>review</h1><p class="muted">Entries with something left to confirm.</p>${data.entries.length ? `<div class="review-list">${data.entries.map((entry) => `<a href="${pathForEntry(entry.id)}" data-link>${escapeHtml(entry.title)}</a>`).join("")}</div>` : `<p class="empty">Nothing left to review.</p>`}<section class="page-section"><h2>Song links</h2><p class="muted section-copy">Openings, endings and insert songs whose anime is here too. Nothing is linked until you add it.</p><div class="anime-songs-slot"></div></section><section class="page-section"><h2>Credits</h2><p class="muted section-copy">Who musiclib says composed, wrote, arranged or sang songs here. Nothing is written until you add it.</p><div class="credit-suggestions-slot"></div></section>`;
    bindAllAnimeSongs();
    bindAllCreditSuggestions();
  } catch (error) {
    renderError(error);
  }
}
