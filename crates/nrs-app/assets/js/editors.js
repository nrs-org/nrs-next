// @ts-check
import { S } from "./state.js";
import { anchors, kindTag } from "./consts.js";
import { renderEntry } from "./entry.js";
import { field, textField } from "./forms.js";
import { escapeHtml, pathForEntry, sendJson, showToast } from "./util.js";

export function closeEditor(action) {
  const panel = action?.closest(".inline-editor-panel");
  const details = panel?.closest(".card-details");
  panel?.remove();
  if (details instanceof HTMLDetailsElement) details.open = false;
}

export function bindRangeOutputs(root) {
  root.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== "range") return;
    const output = event.target.nextElementSibling;
    if (output instanceof HTMLOutputElement) output.value = event.target.value;
  });
}

export function showEditor(host, title, formMarkup, onSubmit, onDelete, { compact = false } = {}) {
  document.querySelectorAll(".inline-editor-panel").forEach((panel) => panel.remove());
  const editor = document.createElement("section");
  editor.className = "inline-editor-panel";
  editor.innerHTML = `<form class="editor-shell" ${compact ? `aria-label="${escapeHtml(title)}"` : ""}>${compact ? "" : `<header><h3>${escapeHtml(title)}</h3><button class="icon-button" type="button" data-action="close-editor" aria-label="Close">×</button></header>`}<div class="editor-form">${formMarkup}<p class="form-error" hidden></p><div class="editor-actions">${onDelete ? '<button class="danger-button" type="button" data-delete>delete</button>' : "<span></span>"}<span></span><button class="button" type="button" data-action="close-editor">cancel</button><button class="button primary" type="submit">${compact ? "save split" : "save"}</button></div></div></form>`;
  if (host.classList.contains("details-body")) {
    host.append(editor);
  } else {
    host.insertAdjacentElement("afterend", editor);
  }
  const shell = editor.querySelector(".editor-shell");
  const form = editor.querySelector(".editor-form");
  if (!(shell instanceof HTMLFormElement) || !(form instanceof HTMLElement)) return;
  bindRangeOutputs(form);
  shell.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (shell.dataset.busy) return;
    shell.dataset.busy = "true";
    shell.querySelectorAll("button").forEach((button) => button.disabled = true);
    const error = form.querySelector(".form-error");
    try {
      const payload = Object.fromEntries(new FormData(shell).entries());
      await onSubmit(payload);
      editor.remove();
    } catch (reason) {
      if (error instanceof HTMLElement) {
        error.hidden = false;
        error.textContent = reason?.message || String(reason);
      }
    } finally {
      delete shell.dataset.busy;
      shell.querySelectorAll("button").forEach((button) => button.disabled = false);
    }
  });
  const deleteButton = editor.querySelector("[data-delete]");
  deleteButton?.addEventListener("click", async () => {
    if (!onDelete || !confirm("Delete this permanently?")) return;
    try {
      await onDelete();
      editor.remove();
    } catch (reason) {
      const error = form.querySelector(".form-error");
      if (error instanceof HTMLElement) {
        error.hidden = false;
        error.textContent = reason?.message || String(reason);
      }
    }
  });
  if (!host.closest(".card-details")) editor.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return editor;
}

// Re-fetches the entry after a write and repaints it in place -- no
// loading placeholder, scroll position and open groups kept -- so a
// save doesn't throw the page back to the top.
export async function refreshEntry(entryId, options = {}) {
  if (location.pathname === pathForEntry(entryId)) await renderEntry(entryId, { ...options, quiet: true });
}

export async function confirmImpact(impactId) {
  if (!S.currentEntryData || !impactId) return;
  const entryId = S.currentEntryData.entry.id;
  try {
    await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/impacts/${encodeURIComponent(impactId)}/confirm`, "POST");
    await refreshEntry(entryId);
    showToast("Impact confirmed");
  } catch (error) {
    showToast(error?.message || String(error), "error");
  }
}

/** Converts an ordinary impact into a shared one; its split editor opens. */
export async function shareImpact(impactId) {
  if (!S.currentEntryData || !impactId) return;
  const entryId = S.currentEntryData.entry.id;
  try {
    await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/impacts/${encodeURIComponent(impactId)}/share`, "POST");
    await refreshEntry(entryId, { keepEditorFor: impactId });
    showToast("Now shared — add entries to the split");
  } catch (error) {
    showToast(error?.message || String(error), "error");
  }
}

export async function deleteRelation(relationId) {
  if (!S.currentEntryData || !relationId || !confirm("Delete this relation?")) return;
  const entryId = S.currentEntryData.entry.id;
  try {
    await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/relations/${encodeURIComponent(relationId)}`, "DELETE");
    await refreshEntry(entryId);
    showToast("Relation deleted");
  } catch (error) {
    showToast(error?.message || String(error), "error");
  }
}

/** An API atom in the shape the raw-edit endpoint takes back. */
export function atomPayload(atom, blend = atom.blend.map(({ anchor, weight }) => [anchor, weight])) {
  return {
    source: atom.source,
    magnitude: atom.magnitude,
    blend,
    time: atom.time.type === "moment" ? "Moment" : { Tail: { peak: atom.time.peak, lambda: atom.time.lambda, cutoff: atom.time.cutoff } },
  };
}

/**
 * One-click reclassification: `− anchor` drops an anchor from this
 * atom's blend, `+ anchor` adds it at weight 1. Each click saves
 * immediately.
 */
export function blendChips(atom, index) {
  const active = atom.blend.map(({ anchor, weight }) => `<button class="blend-chip active" type="button" data-chip data-atom="${index}" data-anchor="${escapeHtml(anchor)}" data-op="remove">− ${escapeHtml(anchor)} <small>${Number(weight).toFixed(2)}</small></button>`);
  const inactive = anchors
    .filter((anchor) => !atom.blend.some((entry) => entry.anchor === anchor))
    .map((anchor) => `<button class="blend-chip" type="button" data-chip data-atom="${index}" data-anchor="${anchor}" data-op="add">+ ${anchor}</button>`);
  return `<div class="blend-chips">${[...active, ...inactive].join("")}</div>`;
}

export function openRawImpactEditor(impact, action) {
  if (!S.currentEntryData) return;
  const entryId = S.currentEntryData.entry.id;
  const rawPath = `/api/v1/entries/${encodeURIComponent(entryId)}/impacts/${encodeURIComponent(impact.id)}/raw`;
  const formMarkup = `${impact.atoms.map((atom, index) => {
    const weights = Object.fromEntries(atom.blend.map(({ anchor, weight }) => [anchor, weight]));
    const choices = [...new Set([...anchors, ...Object.keys(weights)])];
    const source = atom.source_entry
      ? `<a href="${pathForEntry(atom.source_entry.id)}" data-link>${escapeHtml(atom.source_entry.title)}</a> ${kindTag(atom.source_entry.kind)}`
      : `<span class="mono">${escapeHtml(atom.source)}</span>`;
    return `<fieldset class="raw-atom"><legend>source atom ${index + 1}</legend>
      <p class="atom-source">source ${source} <span class="mono dim">· magnitude ${Number(atom.magnitude).toFixed(2)}</span></p>
      ${blendChips(atom, index)}
      <details class="raw-advanced"><summary>edit weights &amp; magnitude</summary>
        <div class="form-grid">${textField({ source: atom.source }, `source${index}`, "source entry", atom.source)}${textField({}, `magnitude${index}`, "magnitude", String(atom.magnitude), "number", 'step="any" required')}</div>
        <div class="raw-blend">${choices.map((anchor) => field(anchor, `<input type="number" name="blend${index}:${escapeHtml(anchor)}" step="any" value="${escapeHtml(weights[anchor] ?? 0)}">`)).join("")}</div>
      </details>
    </fieldset>`;
  }).join("")}${field("note", `<textarea name="note" rows="3">${escapeHtml(impact.note || impact.source_comment || "")}</textarea>`)}`;
  const editor = showEditor(action.closest(".details-body") || action, "Edit impact", formMarkup, async (payload) => {
    const atoms = impact.atoms.map((original, index) => atomPayload(
      { ...original, source: payload[`source${index}`], magnitude: Number(payload[`magnitude${index}`]) },
      Object.entries(payload).filter(([key, value]) => key.startsWith(`blend${index}:`) && Number(value) !== 0).map(([key, value]) => [key.slice(key.indexOf(":") + 1), Number(value)]),
    ));
    await sendJson(rawPath, "PUT", { note: payload.note || "", atoms });
    await refreshEntry(entryId);
    showToast("Impact saved");
  }, async () => {
    await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/impacts/${encodeURIComponent(impact.id)}`, "DELETE");
    await refreshEntry(entryId);
    showToast("Impact deleted");
  });
  editor?.addEventListener("click", async (event) => {
    const chip = event.target instanceof Element ? event.target.closest("[data-chip]") : null;
    if (!(chip instanceof HTMLButtonElement) || editor.dataset.busy) return;
    editor.dataset.busy = "true";
    const chips = editor.querySelectorAll("[data-chip]");
    chips.forEach((button) => { if (button instanceof HTMLButtonElement) button.disabled = true; });
    const atomIndex = Number(chip.dataset.atom);
    const anchor = chip.dataset.anchor;
    const atoms = impact.atoms.map((atom, index) => {
      const blend = atom.blend.map((entry) => [entry.anchor, entry.weight]);
      if (index !== atomIndex) return atomPayload(atom, blend);
      return atomPayload(atom, chip.dataset.op === "remove" ? blend.filter(([name]) => name !== anchor) : [...blend, [anchor, 1]]);
    });
    // The note rides along so a chip click doesn't drop an unsaved
    // edit to it.
    const note = editor.querySelector('textarea[name="note"]');
    try {
      await sendJson(rawPath, "PUT", { note: note instanceof HTMLTextAreaElement ? note.value : "", atoms });
      // Keep this card's editor open so several chips can be
      // clicked in a row.
      await refreshEntry(entryId, { keepEditorFor: impact.id });
    } catch (reason) {
      const error = editor.querySelector(".form-error");
      if (error instanceof HTMLElement) {
        error.hidden = false;
        error.textContent = reason?.message || String(reason);
      }
      chips.forEach((button) => { if (button instanceof HTMLButtonElement) button.disabled = false; });
    } finally {
      delete editor.dataset.busy;
    }
  });
}
