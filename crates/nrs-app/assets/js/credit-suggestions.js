// @ts-check
// Credits the music store suggests: on a song's page, and all of them on the
// review page. Nothing is written until one is added.
import { app, S } from "./state.js";
import { refreshEntry } from "./editors.js";
import { escapeHtml, pathForEntry, sendJson, showToast } from "./util.js";

const link = (entry) => `<a class="relation-title" href="${pathForEntry(entry.id)}" data-link>${escapeHtml(entry.title)}</a>`;

/** Added on entry pages since the app loaded, so they can be taken back there. */
const recent = [];

function row(suggestion, index) {
  const { artist, roles, existing, evidence, notes, problem } = suggestion;
  const said = evidence.map((e) => `${e.role}: ${e.by.join(", ")}`).join(" · ");
  const label = existing === null ? "roles" : "add to roles";
  return `<div class="relation-row anime-song-row credit-row" data-row="${index}">
    <span class="related-what">${link(artist)}<span class="related-phrase">${escapeHtml(roles.join(", "))}</span></span>
    <span class="anime-song-actions">
      <button class="button primary" type="button" data-credit="add" ${problem ? "disabled" : ""}>add credit</button>
      <button class="edit-link" type="button" data-credit="dismiss">dismiss</button>
    </span>
    <label class="credit-roles">
      ${existing === null ? "" : `<code>${escapeHtml(existing)} +</code>`}
      <input type="text" value="${escapeHtml(suggestion.expression)}" aria-label="${label} for ${escapeHtml(artist.title)}" spellcheck="false" autocomplete="off">
    </label>
    <span class="related-details">${escapeHtml(said)}</span>
    ${notes.map((note) => `<span class="credit-note">${escapeHtml(note)}</span>`).join("")}
    ${problem ? `<span class="credit-note error">Can’t add: ${escapeHtml(problem)}</span>` : ""}
  </div>`;
}

const undoButton = `<button class="edit-link" type="button" data-credit="undo-add">undo</button>`;

/** The buttons of every row under `host`; `changed` runs after a write. */
function bindRows(host, suggestions, changed) {
  host.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-credit]") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    const line = button.closest("[data-row]");
    const actions = line?.querySelector(".anime-song-actions");
    if (!(line instanceof HTMLElement) || !actions) return;
    const suggestion = suggestions[Number(line.dataset.row)];
    const { song, artist, roles, existing } = suggestion;
    const dismissal = { song: song.id, artist: artist.id, roles };
    const action = button.dataset.credit;
    const done = (html) => {
      line.dataset.before ||= actions.innerHTML;
      line.classList.add("dismissed");
      actions.innerHTML = html;
    };
    const reopen = () => {
      line.classList.remove("dismissed");
      actions.innerHTML = line.dataset.before || "";
      delete line.dataset.before;
    };
    button.disabled = true;
    try {
      if (action === "add") {
        const input = line.querySelector("input");
        const expression = input?.value.trim() || "";
        const { undo } = await sendJson("/api/v1/credit-suggestions", "POST", { song: song.id, artist: artist.id, expression, existing });
        showToast(`Credited ${artist.title} on ${song.title}`);
        line.dataset.undo = String(undo);
        done(`<span class="muted">added</span>${undoButton}`);
        await changed({ song: song.id, artist, roles, undo });
      } else if (action === "undo-add") {
        await sendJson("/api/v1/credit-suggestions/undo", "POST", { undo: Number(line.dataset.undo) });
        showToast("Undone");
        reopen();
      } else if (action === "dismiss") {
        await sendJson("/api/v1/credit-suggestions/dismissed", "POST", dismissal);
        done(`<span class="muted">dismissed</span><button class="edit-link" type="button" data-credit="undo-dismiss">undo</button>`);
      } else {
        await sendJson("/api/v1/credit-suggestions/dismissed", "DELETE", dismissal);
        reopen();
      }
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      button.disabled = false;
    }
  });
}

// Not `getJson`: it would abort the page's other requests.
async function load(query) {
  const response = await fetch(`/api/v1/credit-suggestions${query}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`);
  return body;
}

function group(title, rows, count) {
  return `<details class="relation-group related-group" open>
    <summary>${title} <span class="count">${count}</span></summary>${rows}</details>`;
}

/** A song's page: nothing shows unless there is something to say. */
export async function bindCreditSuggestions(data) {
  const slot = app.querySelector(".credit-suggestions-slot");
  if (data.entry.store !== "url" || !(slot instanceof HTMLElement)) return;
  let suggestions;
  try {
    ({ suggestions } = await load(`?entry=${encodeURIComponent(data.entry.id)}`));
  } catch (error) {
    if (slot.isConnected) slot.innerHTML = `<p class="muted">Credit suggestions: ${escapeHtml(error?.message || String(error))}</p>`;
    return;
  }
  const page = data.entry.id;
  const added = recent.filter((item) => item.song === page);
  if (S.currentEntryData !== data || !slot.isConnected || (!suggestions.length && !added.length)) return;
  const addedRows = added
    .map((item) => `<div class="relation-row anime-song-row"><span class="related-what">${link(item.artist)}<span class="related-phrase">${escapeHtml(item.roles.join(", "))} added</span></span><span class="anime-song-actions"><button class="edit-link" type="button" data-recent="${item.undo}">undo</button></span></div>`)
    .join("");
  slot.innerHTML = addedRows + (suggestions.length ? group("Suggested credits", suggestions.map(row).join(""), suggestions.length) : "");
  bindRows(slot, suggestions, async (item) => {
    recent.push(item);
    await refreshEntry(page);
  });
  slot.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-recent]") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    button.disabled = true;
    const undo = Number(button.dataset.recent);
    try {
      await sendJson("/api/v1/credit-suggestions/undo", "POST", { undo });
      recent.splice(recent.findIndex((item) => item.undo === undo), 1);
      showToast("Undone");
      await refreshEntry(page);
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      button.disabled = false;
    }
  });
}

/** Every open suggestion, by song, for the review page. */
export async function bindAllCreditSuggestions() {
  const slot = app.querySelector(".credit-suggestions-slot");
  if (!(slot instanceof HTMLElement)) return;
  slot.innerHTML = `<p class="loading">Checking the library’s credits… the first time can take a minute.</p>`;
  let data;
  try {
    data = await load("");
  } catch (error) {
    if (slot.isConnected) slot.innerHTML = `<p class="empty">${escapeHtml(error?.message || String(error))}</p>`;
    return;
  }
  if (!slot.isConnected) return;
  const { suggestions, failed } = data;
  const songs = new Map();
  suggestions.forEach((suggestion, index) => {
    const rows = songs.get(suggestion.song.id) || { song: suggestion.song, rows: [] };
    rows.rows.push(row(suggestion, index));
    songs.set(suggestion.song.id, rows);
  });
  const blocks = [...songs.values()]
    .map(({ song, rows }) => `<div class="credit-song"><h3>${link(song)}</h3>${rows.join("")}</div>`)
    .join("");
  slot.innerHTML = `
    ${failed ? `<p class="muted">${failed} entries could not be checked: a store did not answer.</p>` : ""}
    ${suggestions.length ? group("Credits to add", blocks, suggestions.length) : `<p class="empty">No credits to add.</p>`}`;
  bindRows(slot, suggestions, () => {});
}
