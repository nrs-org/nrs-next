// @ts-check
// "Opening 2 of …" links the music store's anime data suggests: on a
// song's or anime's page, and all of them on the review page.
import { app, S } from "./state.js";
import { refreshEntry } from "./editors.js";
import { escapeHtml, pathForEntry, sendJson, showToast } from "./util.js";

const link = (entry) => `<a class="relation-title" href="${pathForEntry(entry.id)}" data-link>${escapeHtml(entry.title)}</a>`;

/** `page` is the entry whose page this is, or null on the review page. */
function row(suggestion, index, page) {
  const { song, anime, label, linked_version: version } = suggestion;
  const what = page === anime.id
    ? `<span class="related-phrase">${escapeHtml(label)}</span>${link(song)}`
    : page === song.id
      ? `<span class="related-phrase">${escapeHtml(label)} of</span>${link(anime)}`
      : `${link(song)}<span class="related-phrase">${escapeHtml(label.toLowerCase())} of</span>${link(anime)}`;
  const details = [`AnisongDB: “${suggestion.song_name}” by ${suggestion.song_artist}`, suggestion.vintage].filter(Boolean);
  return `<div class="relation-row anime-song-row" data-row="${index}">
    <span class="related-what">${what}</span>
    <span class="anime-song-actions">
      ${version ? "" : `<button class="button primary" type="button" data-anime-song="add">add link</button>`}
      <button class="edit-link" type="button" data-anime-song="dismiss">dismiss</button>
    </span>
    <span class="related-details">${escapeHtml(details.join(" · "))}</span>
    ${version ? `<span class="anime-song-version">Already linked through another version: ${link(version)}</span>` : ""}
  </div>`;
}

/** The buttons of every row under `host`; `added` runs after a link is made. */
function bindRows(host, suggestions, added) {
  host.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-anime-song]") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    const line = button.closest("[data-row]");
    if (!(line instanceof HTMLElement)) return;
    const suggestion = suggestions[Number(line.dataset.row)];
    const pick = { song: suggestion.song.id, anime: suggestion.anime.id };
    const actions = line.querySelector(".anime-song-actions");
    if (!actions) return;
    const action = button.dataset.animeSong;
    button.disabled = true;
    try {
      if (action === "add") {
        await sendJson("/api/v1/anime-songs", "POST", pick);
        showToast(`Linked ${suggestion.song.title} to ${suggestion.anime.title}`);
        await added(line, actions);
      } else if (action === "dismiss") {
        const before = actions.innerHTML;
        await sendJson("/api/v1/anime-songs/dismissed", "POST", pick);
        line.classList.add("dismissed");
        actions.innerHTML = `<span class="muted">dismissed</span><button class="edit-link" type="button" data-anime-song="undo">undo</button>`;
        line.dataset.before = before;
      } else {
        await sendJson("/api/v1/anime-songs/dismissed", "DELETE", pick);
        line.classList.remove("dismissed");
        actions.innerHTML = line.dataset.before || "";
      }
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      button.disabled = false;
    }
  });
}

// Not `getJson`: it would abort the page's other requests.
async function load(query) {
  const response = await fetch(`/api/v1/anime-songs${query}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`);
  return body;
}

function group(title, rows, count, open = true) {
  return `<details class="relation-group related-group" ${open ? "open" : ""}>
    <summary>${title} <span class="count">${count}</span></summary>${rows}</details>`;
}

/** An entry's page: nothing shows unless there is something to say. */
export async function bindAnimeSongs(data) {
  const slot = app.querySelector(".anime-songs-slot");
  if (data.entry.store !== "url" || !(slot instanceof HTMLElement)) return;
  let suggestions;
  try {
    ({ suggestions } = await load(`?entry=${encodeURIComponent(data.entry.id)}`));
  } catch {
    return;
  }
  if (S.currentEntryData !== data || !slot.isConnected || !suggestions.length) return;
  const page = data.entry.id;
  slot.innerHTML = group("Anime songs", suggestions.map((s, i) => row(s, i, page)).join(""), suggestions.length);
  bindRows(slot, suggestions, () => refreshEntry(page));
}

/** Every open suggestion, for the review page. */
export async function bindAllAnimeSongs() {
  const slot = app.querySelector(".anime-songs-slot");
  if (!(slot instanceof HTMLElement)) return;
  slot.innerHTML = `<p class="loading">Checking the library’s songs… the first time can take a minute.</p>`;
  let data;
  try {
    data = await load("");
  } catch (error) {
    if (slot.isConnected) slot.innerHTML = `<p class="empty">${escapeHtml(error?.message || String(error))}</p>`;
    return;
  }
  if (!slot.isConnected) return;
  const { suggestions, failed } = data;
  const rows = (covered) => suggestions
    .map((s, i) => (Boolean(s.linked_version) === covered ? row(s, i, null) : ""))
    .join("");
  const versions = suggestions.filter((s) => s.linked_version).length;
  const open = suggestions.length - versions;
  slot.innerHTML = `
    ${failed ? `<p class="muted">${failed} entries could not be checked: a store did not answer.</p>` : ""}
    ${open ? group("Anime songs to link", rows(false), open) : `<p class="empty">No song links to add.</p>`}
    ${versions ? group("Another version is linked already", rows(true), versions, false) : ""}`;
  bindRows(slot, suggestions, (line, actions) => {
    line.classList.add("dismissed");
    actions.innerHTML = `<span class="muted">added</span>`;
  });
}
