// @ts-check
import { app, S } from "./state.js";
import { kindTag } from "./consts.js";
import { refreshEntry, showEditor } from "./editors.js";
import { field, rangeField, selectField, textField } from "./forms.js";
import { progressBasis } from "./profile.js";
import { escapeHtml, getJson, pathForEntry, renderError, sendJson, showToast } from "./util.js";

export const progressStatuses = ["active", "paused", "planned", "completed", "dropped"];

export const progressUnits = {
  episode: ["episode", "ep"],
  chapter: ["chapter", "ch"],
  volume: ["volume", "vol"],
  minute: ["minute", "min"],
};

export function progressStatusLabel(status, kind) {
  if (status !== "active") return status;
  if (kind === "literature") return "reading";
  if (kind === "game" || kind === "vn") return "playing";
  if (kind === "album" || kind === "track") return "listening";
  return "watching";
}

export function defaultProgressUnit(kind) {
  if (kind === "anime") return "episode";
  if (kind === "literature") return "chapter";
  return "minute";
}

// The store's total for `unit`, from `/progress-basis`.
export function basisTotal(basis, unit) {
  const key = { episode: "episodes", chapter: "chapters", volume: "volumes", minute: "length_minutes" }[unit];
  // A still-airing show or running series has a count of 0: unknown.
  return basis?.[key] || null;
}

export function formatCount(value) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

export function progressCount(progress) {
  const unit = progressUnits[progress.unit]?.[1] || progress.unit;
  const total = progress.total ? formatCount(progress.total) : "?";
  return `${formatCount(progress.current)} / ${total} ${unit}`;
}

export function progressBar(progress) {
  if (!progress.total) return "";
  const share = Math.min(1, progress.current / progress.total);
  return `<div class="progress-bar" data-status="${escapeHtml(progress.status)}"><span style="width: ${(share * 100).toFixed(1)}%"></span></div>`;
}

export function progressPath(entryId, suffix = "") {
  return `/api/v1/entries/${encodeURIComponent(entryId)}/progress${suffix}`;
}

export function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function progressPayload(progress, changes = {}) {
  const { status, unit, current, total, started, finished, rewatch, boredom, unit_minutes, scored } = { ...progress, ...changes };
  return { status, unit, current, total, started, finished, rewatch, boredom, unit_minutes, scored };
}

// What one unit is worth when nothing says otherwise: the store's episode
// length (20 for TV, as the importer counts it), a minute for minutes.
export async function defaultUnitMinutes(entryId, unit) {
  if (unit === "minute") return 1;
  if (unit === "episode") return (await progressBasis(entryId))?.episode_minutes || 20;
  return null;
}

export function progressScoreMarkup(progress) {
  const unit = progressUnits[progress.unit]?.[1] || progress.unit;
  if (!progress.scored) {
    return `<p class="muted progress-score">Not scored from progress: its impacts were changed by hand and are left as they are. <button class="link-button" type="button" data-progress-rescore>score from progress</button></p>`;
  }
  if (progress.unit_minutes == null) {
    return `<p class="muted progress-score">Scored once minutes per ${escapeHtml(unit)} are set. <button class="link-button" type="button" data-progress-edit>set them</button></p>`;
  }
  const parts = [`boredom ${formatCount(progress.boredom ?? 1)}`];
  if (progress.unit !== "minute") parts.push(`${formatCount(progress.unit_minutes)} min/${escapeHtml(unit)}`);
  return `<p class="muted progress-score">Scored as you go · ${parts.join(" · ")}</p>`;
}

export function progressPanelMarkup(data, progress) {
  if (!progress) {
    return `<h2>Progress</h2>
      <p class="empty">Not tracked.</p>
      <div class="section-actions progress-actions">
        <button class="button primary" type="button" data-progress-start="active">start ${escapeHtml(progressStatusLabel("active", data.entry.kind))}</button>
        <button class="button" type="button" data-progress-start="planned">plan</button>
      </div>`;
  }
  const kind = data.entry.kind;
  const open = !["completed", "dropped"].includes(progress.status);
  const dates = [
    progress.started ? `started ${escapeHtml(progress.started)}` : "",
    progress.finished ? `${progress.status === "dropped" ? "dropped" : "finished"} ${escapeHtml(progress.finished)}` : "",
    progress.rewatch ? `rewatch ×${progress.rewatch}` : "",
  ].filter(Boolean).join(" · ");
  return `<h2>Progress</h2>
    <div class="progress-line">
      <select class="progress-status" data-status="${escapeHtml(progress.status)}" aria-label="progress status">
        ${progressStatuses.map((status) => `<option value="${status}" ${status === progress.status ? "selected" : ""}>${escapeHtml(progressStatusLabel(status, kind))}</option>`).join("")}
      </select>
      <div class="progress-counter">
        ${open ? `<button class="icon-button" type="button" data-progress-step="-1" aria-label="one less">−</button>` : ""}
        <span class="mono">${escapeHtml(progressCount(progress))}</span>
        ${open ? `<button class="icon-button" type="button" data-progress-step="1" aria-label="one more">+</button>` : ""}
      </div>
    </div>
    ${progressBar(progress)}
    ${dates ? `<p class="muted progress-dates">${dates}</p>` : ""}
    ${progressScoreMarkup(progress)}
    <div class="section-actions progress-actions">
      ${open ? `<button class="button primary" type="button" data-progress-finish="completed">finish</button>` : ""}
      ${open ? `<button class="button" type="button" data-progress-finish="dropped">drop</button>` : ""}
      <button class="button" type="button" data-progress-edit>edit</button>
      <button class="button subtle" type="button" data-progress-clear>stop tracking</button>
    </div>`;
}

/**
 * The entry's progress panel. Every write syncs the entry's impacts on the
 * server, so the whole entry repaints after one (score and impacts move).
 */
export async function bindProgress(data) {
  const panel = app.querySelector("[data-progress]");
  if (!(panel instanceof HTMLElement)) return;
  const entryId = data.entry.id;
  let progress;
  try {
    const response = await fetch(progressPath(entryId));
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `HTTP ${response.status}`);
    progress = (await response.json()).progress;
  } catch (error) {
    if (S.currentEntryData === data && panel.isConnected) panel.innerHTML = `<h2>Progress</h2><p class="error">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`;
    return;
  }
  if (S.currentEntryData !== data || !panel.isConnected) return;
  panel.innerHTML = progressPanelMarkup(data, progress);

  const put = async (body) => {
    await sendJson(progressPath(entryId), "PUT", body);
    await refreshEntry(entryId);
  };
  const guard = (action) => async (event) => {
    const button = event.currentTarget;
    if (button instanceof HTMLButtonElement || button instanceof HTMLSelectElement) button.disabled = true;
    try {
      await action(event);
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      if (button instanceof HTMLButtonElement || button instanceof HTMLSelectElement) button.disabled = false;
    }
  };
  panel.querySelectorAll("[data-progress-start]").forEach((button) => button.addEventListener("click", guard(async () => {
    const status = button.getAttribute("data-progress-start");
    const unit = defaultProgressUnit(data.entry.kind);
    const basis = await progressBasis(entryId);
    await put({
      status,
      unit,
      current: 0,
      total: basisTotal(basis, unit),
      started: status === "active" ? todayIso() : null,
      finished: null,
      rewatch: 0,
      boredom: null,
      unit_minutes: await defaultUnitMinutes(entryId, unit),
      scored: true,
    });
  })));
  panel.querySelectorAll("[data-progress-step]").forEach((button) => button.addEventListener("click", guard(async () => {
    const by = Number(button.getAttribute("data-progress-step"));
    const next = (await sendJson(progressPath(entryId, "/step"), "POST", { by })).progress;
    await refreshEntry(entryId);
    const host = app.querySelector("[data-progress]");
    if (by > 0 && next.total && next.current >= next.total && host instanceof HTMLElement && S.currentEntryData) {
      openProgressFinish(S.currentEntryData, next, "completed", host);
    }
  })));
  panel.querySelector(".progress-status")?.addEventListener("change", guard(async (event) => {
    const select = event.currentTarget;
    if (!(select instanceof HTMLSelectElement)) return;
    if (select.value === "completed" || select.value === "dropped") {
      const status = select.value;
      select.value = progress.status;
      select.disabled = false;
      openProgressFinish(data, progress, status, panel);
      return;
    }
    const changes = { status: select.value };
    if (select.value === "active" && !progress.started) changes.started = todayIso();
    await put(progressPayload(progress, changes));
  }));
  panel.querySelectorAll("[data-progress-finish]").forEach((button) => button.addEventListener("click", () => {
    openProgressFinish(data, progress, button.getAttribute("data-progress-finish"), panel);
  }));
  panel.querySelectorAll("[data-progress-edit]").forEach((button) => button.addEventListener("click", () => openProgressEditor(data, progress, panel)));
  panel.querySelector("[data-progress-rescore]")?.addEventListener("click", guard(async () => {
    const unitMinutes = progress.unit_minutes ?? await defaultUnitMinutes(entryId, progress.unit);
    await put(progressPayload(progress, { scored: true, unit_minutes: unitMinutes }));
    showToast("Scored from progress again");
  }));
  panel.querySelector("[data-progress-clear]")?.addEventListener("click", guard(async () => {
    if (!confirm("Stop tracking this entry? Its impacts are kept.")) return;
    await sendJson(progressPath(entryId), "DELETE");
    await refreshEntry(entryId);
  }));
}

// The fields an impact is computed from: boredom, minutes per unit, and
// whether the impacts follow the row at all.
export function progressScoreFields(progress, fields) {
  const unitLabel = progressUnits[progress.unit]?.[0] || progress.unit;
  return `
    ${rangeField(fields, "boredom", "boredom (1 = never bored)", "1")}
    ${progress.unit === "minute" ? "" : textField(fields, "unit_minutes", `minutes per ${unitLabel}`, "", "number", 'step="any" min="0"')}`;
}

export function scoredCheckbox(checked) {
  return `<label class="form-check"><input type="checkbox" name="scored" ${checked ? "checked" : ""}> score from progress (the consumed impact follows these numbers)</label>`;
}

export function scoreValues(progress, payload) {
  return {
    boredom: payload.boredom === undefined ? progress.boredom : Number(payload.boredom),
    unit_minutes: progress.unit === "minute" ? 1 : numberOrNull(payload.unit_minutes),
    scored: Boolean(payload.scored),
  };
}

export function progressFields(progress) {
  const unitChoices = Object.entries(progressUnits).map(([key, [label]]) => [key, label]);
  const fields = { ...progress, boredom: formatCount(progress.boredom ?? 1), unit_minutes: progress.unit_minutes == null ? "" : formatCount(progress.unit_minutes) };
  return `<div class="form-grid">
    ${selectField(fields, "status", "status", progressStatuses.map((status) => [status, status]))}
    ${selectField(fields, "unit", "counted in", unitChoices)}
    ${textField(fields, "current", "progress", "0", "number", 'step="any" min="0" required')}
    ${textField(fields, "total", "total", "", "number", 'step="any" min="0" placeholder="unknown"')}
    ${textField(fields, "started", "started", "", "date")}
    ${textField(fields, "finished", "finished", "", "date")}
    ${textField(fields, "rewatch", "earlier rewatches", "0", "number", 'step="1" min="0"')}
    ${progressScoreFields(progress, fields)}
  </div>
  ${scoredCheckbox(progress.scored)}`;
}

export function numberOrNull(value) {
  return value === undefined || String(value).trim() === "" ? null : Number(value);
}

export function openProgressEditor(data, progress, host) {
  showEditor(host, "Edit progress", progressFields(progress), async (payload) => {
    const unit = payload.unit;
    const body = {
      status: payload.status,
      unit,
      current: Number(payload.current),
      total: numberOrNull(payload.total),
      started: payload.started || null,
      finished: payload.finished || null,
      rewatch: Number(payload.rewatch || 0),
      ...scoreValues({ ...progress, unit }, payload),
    };
    await sendJson(progressPath(data.entry.id), "PUT", body);
    await refreshEntry(data.entry.id);
  });
}

/**
 * Finishing or dropping: confirms the count and the date, with the
 * scoring values to check one last time.
 */
export async function openProgressFinish(data, progress, status, host) {
  const entryId = data.entry.id;
  const unitMinutes = progress.unit_minutes ?? await defaultUnitMinutes(entryId, progress.unit);
  // Nothing counted yet (started, then finished straight away): all of
  // it. Otherwise the count so far, not the total: a total can be a
  // still-airing show's planned count, and counting unwatched episodes
  // inflates the score.
  const current = status === "completed" && !progress.current && progress.total ? progress.total : progress.current;
  const unitLabel = progressUnits[progress.unit]?.[0] || progress.unit;
  const fields = {
    current: formatCount(current),
    finished: progress.finished || todayIso(),
    boredom: formatCount(progress.boredom ?? 1),
    unit_minutes: unitMinutes == null ? "" : formatCount(unitMinutes),
  };
  const body = `
    ${status === "dropped" ? `<p class="form-note editor-intro">A dropped impact is added while it stays dropped.</p>` : ""}
    <div class="form-grid">
      ${textField(fields, "current", `${unitLabel}s done`, "", "number", 'step="any" min="0" required')}
      ${textField(fields, "finished", status === "dropped" ? "dropped on" : "finished on", "", "date")}
      ${progressScoreFields(progress, fields)}
    </div>
    ${scoredCheckbox(progress.scored)}`;
  const editor = showEditor(host, status === "dropped" ? "Drop" : "Finish", body, async (payload) => {
    const request = progressPayload(progress, {
      status,
      current: Number(payload.current),
      finished: payload.finished || null,
      ...scoreValues(progress, payload),
    });
    if (status === "completed" && request.total == null) request.total = request.current;
    await sendJson(progressPath(entryId), "PUT", request);
    showToast(status === "dropped" ? "Dropped" : "Finished");
    await refreshEntry(entryId);
  });
  const total = progress.total;
  const input = editor?.querySelector('input[name="current"]');
  if (status === "completed" && total && current < total && input instanceof HTMLInputElement) {
    const hint = document.createElement("small");
    hint.className = "store-hint";
    hint.innerHTML = `of ${escapeHtml(formatCount(total))} <button class="link-button" type="button">all ${escapeHtml(formatCount(total))}</button>`;
    hint.querySelector("button")?.addEventListener("click", () => { input.value = formatCount(total); });
    input.closest(".form-field")?.append(hint);
  }
}

export async function renderProgress() {
  S.currentEntryData = null;
  document.title = "Progress — NRS";
  const lead = `<h1>progress</h1><p class="muted">What's being watched, read, and played, and what's next.</p>`;
  app.innerHTML = `${lead}<p class="loading">Loading progress…</p>`;
  let items;
  try {
    items = (await getJson("/api/v1/progress")).items;
  } catch (error) {
    renderError(error);
    return;
  }
  const row = ({ entry, progress }) => `<div class="progress-row" data-entry="${escapeHtml(entry.id)}">
      <a href="${pathForEntry(entry.id)}" data-link>${escapeHtml(entry.title)}</a>
      ${kindTag(entry.kind)}
      <span class="mono muted">${escapeHtml(progressCount(progress))}</span>
      ${["completed", "dropped"].includes(progress.status) ? "<span></span>" : `<button class="button" type="button" data-step aria-label="one more">+1</button>`}
      ${progressBar(progress)}
    </div>`;
  const groups = [
    ["active", "In progress", true],
    ["paused", "Paused", true],
    ["planned", "Planned", true],
    ["completed", "Completed", false],
    ["dropped", "Dropped", false],
  ];
  const groupMarkup = ([status, title, open]) => {
    const rows = items.filter((item) => item.progress.status === status);
    if (!rows.length) return "";
    const list = `<div class="progress-list">${rows.map(row).join("")}</div>`;
    return open
      ? `<section class="page-section"><h2>${title} <span class="count">${rows.length}</span></h2>${list}</section>`
      : `<details class="page-section progress-group"><summary><h2>${title} <span class="count">${rows.length}</span></h2></summary>${list}</details>`;
  };
  app.innerHTML = items.length
    ? `${lead}<div class="progress-page">${groups.map(groupMarkup).join("")}</div>`
    : `${lead}<p class="empty">Nothing tracked yet. Start tracking from an entry's page.</p>`;
  app.querySelector(".progress-page")?.addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-step]") : null;
    const rowElement = button?.closest(".progress-row");
    const item = items.find(({ entry }) => entry.id === rowElement?.getAttribute("data-entry"));
    if (!(button instanceof HTMLButtonElement) || !rowElement || !item) return;
    button.disabled = true;
    try {
      item.progress = (await sendJson(progressPath(item.entry.id, "/step"), "POST", { by: 1 })).progress;
      rowElement.outerHTML = row(item);
      if (item.progress.total != null && item.progress.current >= item.progress.total) {
        showToast(`${item.entry.title}: all done. Finish it from its page.`);
      }
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      button.disabled = false;
    }
  });
}
