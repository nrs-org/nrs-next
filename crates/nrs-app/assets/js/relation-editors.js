// @ts-check
import { S } from "./state.js";
import { anchors, kindSelect, kindTag, relationKinds, roleNames } from "./consts.js";
import { bindRangeOutputs, refreshEntry, showEditor } from "./editors.js";
import { renderEntry } from "./entry.js";
import { field, fieldValue, rangeField, selectField } from "./forms.js";
import { formatPercent, transformMarkup } from "./relations.js";
import { navigate } from "./router.js";
import { bindSplitTree } from "./split.js";
import { escapeHtml, getJson, pathForEntry, sendJson, showToast } from "./util.js";

export function entryPickerField(name, label, id, title, placeholder = "search entries…", optional = false) {
  return `<div class="form-field entry-picker" data-entry-picker>
    <span>${escapeHtml(label)}</span>
    <div class="entry-picker-body">
      <input type="hidden" name="${name}" value="${escapeHtml(id)}">
      <input type="search" data-entry-query value="${escapeHtml(title || id)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" ${id || optional ? "" : "required"}>
      <small class="dim mono" data-entry-id>${escapeHtml(id)}</small>
      <div class="entry-picker-results" data-entry-results></div>
    </div>
  </div>`;
}

export function bindEntryPickers(root, onChoose = null) {
  root.querySelectorAll("[data-entry-picker]").forEach((picker) => {
    const hidden = picker.querySelector('input[type="hidden"]');
    const query = picker.querySelector("[data-entry-query]");
    const idLabel = picker.querySelector("[data-entry-id]");
    const results = picker.querySelector("[data-entry-results]");
    if (!(hidden instanceof HTMLInputElement) || !(query instanceof HTMLInputElement) || !results || !idLabel) return;
    let timer;
    let controller;
    const choose = (id, title) => {
      hidden.value = id;
      query.value = title || id;
      idLabel.textContent = id;
      results.innerHTML = "";
      onChoose?.(id, title);
    };
    query.addEventListener("input", () => {
      hidden.value = query.value.trim();
      idLabel.textContent = "";
      clearTimeout(timer);
      const text = query.value.trim();
      if (!text) {
        results.innerHTML = "";
        return;
      }
      timer = setTimeout(async () => {
        controller?.abort();
        controller = new AbortController();
        try {
          const response = await fetch(`/api/v1/entries?q=${encodeURIComponent(text)}&limit=8`, { signal: controller.signal });
          const found = await response.json();
          results.innerHTML = (found.entries || []).map((entry) => `<button type="button" class="split-result" data-pick="${escapeHtml(entry.id)}" data-title="${escapeHtml(entry.title)}">${escapeHtml(entry.title)} ${kindTag(entry.kind)} <span class="dim mono">${escapeHtml(entry.id)}</span></button>`).join("") || `<span class="dim">no match — the text is used as a raw id</span>`;
          results.querySelectorAll("[data-pick]").forEach((pick) => pick.addEventListener("click", () => choose(pick.dataset.pick, pick.dataset.title)));
        } catch (error) {
          if (error?.name !== "AbortError") showToast(error?.message || String(error), "error");
        }
      }, 200);
    });
    query.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const first = results.querySelector("[data-pick]");
      if (first instanceof HTMLElement) {
        event.preventDefault();
        first.click();
      }
    });
  });
}

export function splitEntries(node) {
  return node.type === "member" ? [node.entry] : node.children.flatMap(splitEntries);
}

export function defaultSourceSettings(link, weights) {
  if (link?.settings) return link.settings;
  const existing = link?.transform;
  const remixWeight = weights.find(([kind]) => kind === "remix")[1];
  const usesScalar = existing?.type === "scalar" || existing?.type === "scalar_with_overrides";
  return {
    transformation: "remix",
    weight: existing?.type === "regional" ? 0 : usesScalar && existing.factor !== remixWeight ? existing.factor : null,
    anchor_weights: Object.fromEntries((existing?.weights || []).map(({ anchor, weight }) => [anchor, weight])),
  };
}

export function sourcePercent(text, label) {
  const input = text.trim().replace(/%$/, "").trim();
  const percent = Number(input);
  if (!input || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new Error(`Enter 0–100% for ${label}.`);
  }
  return percent / 100;
}

export function sourceCreditEditor(title, settings, weights, anchors) {
  const section = document.createElement("section");
  section.className = "derivation-credit";
  const presets = new Map(weights);
  const choices = weights.map(([kind, weight]) => [kind, `${kind[0].toUpperCase()}${kind.slice(1)} · ${formatPercent(weight)} credit`]);
  const percentInput = (attribute, value) => `<span class="split-value"><input type="text" inputmode="decimal" ${attribute} value="${escapeHtml(value == null ? "" : Number((value * 100).toPrecision(9)))}"><span aria-hidden="true">%</span></span>`;
  const anchorRow = (anchor, weight) => `<div class="derivation-anchor">
    <select data-credit-anchor aria-label="Scoring anchor">${anchors.map((key) => `<option value="${escapeHtml(key)}" ${key === anchor ? "selected" : ""}>${escapeHtml(key)}</option>`).join("")}</select>
    ${percentInput('data-anchor-credit aria-label="Anchor credit percent"', weight)}
    <button type="button" class="chip-x" data-remove-anchor aria-label="Remove anchor credit">×</button>
  </div>`;
  section.innerHTML = `
    <div class="derivation-credit-heading">
      <span class="derivation-credit-name" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
      ${selectField({ credit_type: settings.transformation }, "credit_type", "Type", choices)}
    </div>
    <details class="raw-advanced"><summary>credit overrides</summary>
      ${field("Credit at a 100% source share", percentInput("data-base-credit", settings.weight))}
      <div data-anchor-credits>${Object.entries(settings.anchor_weights).map(([anchor, weight]) => anchorRow(anchor, weight)).join("")}</div>
      ${anchors.length ? '<button type="button" class="link-button" data-add-anchor>add anchor override</button>' : ""}
    </details>`;
  const kind = section.querySelector('select[name="credit_type"]');
  const base = section.querySelector("[data-base-credit]");
  const anchorList = section.querySelector("[data-anchor-credits]");
  const updateDefault = () => { base.placeholder = String(presets.get(kind.value) * 100); };
  kind.addEventListener("change", updateDefault);
  updateDefault();
  section.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("[data-remove-anchor]")) event.target.closest(".derivation-anchor")?.remove();
    if (event.target.closest("[data-add-anchor]")) {
      const used = new Set(Array.from(anchorList.querySelectorAll("[data-credit-anchor]"), (select) => select.value));
      const anchor = anchors.find((key) => !used.has(key));
      if (!anchor) return;
      anchorList.insertAdjacentHTML("beforeend", anchorRow(anchor, presets.get(kind.value)));
      anchorList.lastElementChild.querySelector("select").focus();
    }
  });
  return {
    section,
    read: () => {
      const overrides = new Map();
      anchorList.querySelectorAll(".derivation-anchor").forEach((row) => {
        const anchor = row.querySelector("[data-credit-anchor]").value;
        if (overrides.has(anchor)) throw new Error(`Choose one ${anchor} override for ${title}.`);
        overrides.set(anchor, sourcePercent(row.querySelector("[data-anchor-credit]").value, `${title} (${anchor})`));
      });
      return {
        transformation: kind.value,
        weight: base.value.trim() ? sourcePercent(base.value, `${title}'s default credit`) : null,
        anchor_weights: Object.fromEntries(overrides),
      };
    },
  };
}

export async function openDerivationEditor(work, action) {
  const data = S.currentEntryData;
  if (!data || !work) return;
  const path = `/api/v1/entries/${encodeURIComponent(work)}/derivations`;
  action.disabled = true;
  try {
    const saved = await getJson(path);
    if (S.currentEntryData !== data || !action.isConnected) return;
    const host = action.closest(".relation-row, .section-actions") || action;
    const links = new Map(saved.sources.map((row) => [row.source, row]));
    const configs = new Map();
    const selected = saved.sources.find((row) => row.id === action.dataset.id) || (saved.sources.length === 1 ? saved.sources[0] : null);
    const hadSplit = saved.split.children.length > 0;
    const markup = `<div class="derivation-editor">
      ${work !== data.entry.id ? `<p class="derivation-work">Sources of ${escapeHtml(saved.title)}</p>` : ""}
      <div data-source-settings></div>
      <div class="card-split" data-derivation-split hidden></div>
      <details class="raw-advanced" data-other-sources ${hadSplit ? "" : "open"}>
        <summary>source links</summary>
        <div data-other-source-list></div>
      </details>
      <div class="derivation-tools">
        <details class="raw-advanced" data-standalone-picker ${!hadSplit && !saved.sources.length ? "open" : ""}>
          <summary>add source</summary>
          <div class="derivation-source-picker">${entryPickerField("standalone_source", "Source", "", "", "search entries…", true)}<button type="button" class="link-button" data-add-standalone>add</button></div>
        </details>
        <button type="button" class="link-button" data-enable-source-split>split source credit</button>
        ${hadSplit ? "" : '<button type="button" class="link-button" data-cancel-source-split hidden>cancel split</button>'}
      </div>
    </div>`;
    let controller;
    let splitting = false;
    let activeSource;
    const editor = showEditor(host, `Source credit for ${saved.title}`, markup, async () => {
      const split = controller?.getTree();
      const ids = split ? splitEntries(split) : [];
      const sources = ids.map((source) => ({
        id: links.get(source)?.id || null,
        source,
        settings: { ...(configs.get(source)?.read() ?? defaultSourceSettings(links.get(source), saved.weights)), share: 0 },
      }));
      const assigned = new Set(ids);
      const dropped = [...links.values()].filter((row) => row.id && row.settings?.share != null && !assigned.has(row.source));
      if (dropped.length && !confirm(`Delete the source link${dropped.length > 1 ? "s" : ""} for ${dropped.map((row) => row.title).join(", ")}? ${dropped.length > 1 ? "They were" : "It was"} removed from the split.`)) {
        throw new Error("save cancelled: put the source back into the split to keep its link");
      }
      for (const row of links.values()) {
        if (row.settings?.share != null || assigned.has(row.source)) continue;
        const config = configs.get(row.source);
        const credit = config?.read();
        const edited = credit && JSON.stringify(credit) !== config.original;
        const settings = edited ? { ...credit, share: null }
          : row.id ? row.settings
            : { ...defaultSourceSettings(row, saved.weights), share: null };
        sources.push({ id: row.id || null, source: row.source, settings });
      }
      await sendJson(path, "PUT", { revision: saved.revision, sources, split: ids.length ? split : null });
      await refreshEntry(data.entry.id);
      showToast(ids.length ? "Source split saved" : "Source credit saved");
    }, null, { compact: true });
    if (!editor) return;
    editor.classList.add("relation-split-panel");
    const settingsHost = editor.querySelector("[data-source-settings]");
    const splitHost = editor.querySelector("[data-derivation-split]");
    const outsidePanel = editor.querySelector("[data-other-sources]");
    const outsideList = editor.querySelector("[data-other-source-list]");
    const enableButton = editor.querySelector("[data-enable-source-split]");
    const cancelButton = editor.querySelector("[data-cancel-source-split]");
    const picker = editor.querySelector("[data-standalone-picker]");
    const saveButton = editor.querySelector('button[type="submit"]');
    const renderSources = (split = controller?.getTree()) => {
      const assigned = new Set(split ? splitEntries(split) : []);
      const shown = links.get(activeSource);
      if (!assigned.has(activeSource) && (!shown || shown.settings?.share != null)) {
        settingsHost.replaceChildren();
        activeSource = undefined;
      }
      settingsHost.classList.toggle("single-source", links.size <= 1 && assigned.size <= 1);
      const outside = [...links.values()].filter((row) => row.settings?.share == null && !assigned.has(row.source));
      const visible = !splitting && outside.length === 1 && outside[0].source === activeSource && outside[0].id ? [] : outside;
      outsidePanel.hidden = visible.length === 0;
      outsidePanel.querySelector("summary").textContent = splitting ? "other source links" : "source links";
      outsideList.innerHTML = visible.map((row) => `<div class="derivation-legacy-row">
        <button type="button" class="link-button" data-edit-source-link="${escapeHtml(row.source)}">${escapeHtml(row.title)}</button>
        <span class="source-weight">${transformMarkup(row.transform)}</span>
        ${splitting ? `<button type="button" class="link-button" data-include-source="${escapeHtml(row.source)}">add to split</button>` : ""}
        ${row.id ? "" : `<button type="button" class="chip-x" data-drop-source="${escapeHtml(row.source)}" aria-label="Remove source">×</button>`}
      </div>`).join("");
    };
    const openCredit = (id, title, focus = true) => {
      activeSource = id;
      if (!configs.has(id)) {
        const config = sourceCreditEditor(title, defaultSourceSettings(links.get(id), saved.weights), saved.weights, saved.anchors);
        configs.set(id, { ...config, original: JSON.stringify(config.read()) });
      }
      settingsHost.replaceChildren(configs.get(id).section);
      renderSources();
      if (focus) settingsHost.querySelector("select")?.focus({ preventScroll: true });
    };
    const setSplitVisible = (visible) => {
      splitting = visible;
      splitHost.hidden = !visible;
      enableButton.hidden = visible;
      picker.hidden = visible;
      if (cancelButton) cancelButton.hidden = !visible;
      saveButton.textContent = visible ? "save split" : "save";
    };
    const startSplit = () => {
      setSplitVisible(true);
      controller = bindSplitTree(splitHost, {
        split: saved.split,
        members: [...links.values()].map((row) => ({ id: row.source, entry: { title: row.title } })),
        entryId: null,
        onSave: null,
        sourceOptions: { work, onChange: renderSources, onEdit: openCredit },
      });
    };
    enableButton.addEventListener("click", () => {
      const row = links.get(activeSource);
      startSplit();
      if (row) controller.addMember(row.source, row.title, 1);
      splitHost.querySelector("[data-share], [data-add]")?.focus();
    });
    cancelButton?.addEventListener("click", () => {
      controller = undefined;
      splitHost.replaceChildren();
      setSplitVisible(false);
      renderSources();
      enableButton.focus();
    });
    outsideList.addEventListener("click", (event) => {
      if (!(event.target instanceof HTMLElement)) return;
      const { editSourceLink, includeSource, dropSource } = event.target.dataset;
      const row = links.get(editSourceLink || includeSource || dropSource);
      if (!row) return;
      if (dropSource) {
        links.delete(row.source);
        configs.delete(row.source);
        renderSources();
        return;
      }
      if (includeSource) controller.addMember(row.source, row.title, controller.getTree().children.length ? 0 : 1);
      openCredit(row.source, row.title);
    });
    const addStandalone = (id, title) => {
      if (!id || id === work || links.has(id)) {
        showToast("Choose a different entry to add as a source", "error");
        return;
      }
      links.set(id, { source: id, title: title || id });
      picker.querySelectorAll("input").forEach((input) => { input.value = ""; });
      picker.querySelector("[data-entry-id]").textContent = "";
      picker.open = false;
      openCredit(id, title || id);
    };
    bindEntryPickers(picker, addStandalone);
    const addEnteredSource = () => {
      addStandalone(picker.querySelector('input[name="standalone_source"]').value.trim());
    };
    picker.querySelector("[data-add-standalone]").addEventListener("click", addEnteredSource);
    picker.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.defaultPrevented || !event.target.matches("[data-entry-query]")) return;
      event.preventDefault();
      addEnteredSource();
    });
    if (hadSplit) startSplit();
    else setSplitVisible(false);
    if (selected) {
      openCredit(selected.source, selected.title, Boolean(action.dataset.id));
      if (hadSplit && selected.settings?.share == null) outsidePanel.open = true;
    }
    else renderSources();
  } catch (error) {
    if (error?.name !== "AbortError") showToast(error?.message || String(error), "error");
  } finally {
    action.disabled = false;
  }
}

export function relationKindFields(kind, fields) {
  if (kind === "contains") return rangeField(fields, "factor", "borrowed weight", "1");
  if (kind === "killed_by") return `${rangeField(fields, "potential", "lost potential")}${rangeField(fields, "effect", "actual effect")}`;
  if (kind === "feature_music") return `<p class="form-note full">Fixed 0.2 on the Music anchor only — no extra parameters.</p>`;
  if (kind === "credit") return `${field("roles", `<input name="roles" type="text" value="${escapeHtml(fieldValue(fields, "roles"))}" placeholder="vocal+image/2" required list="role-names" autocomplete="off"><datalist id="role-names">${roleNames.map((name) => `<option value="${name}">`).join("")}</datalist>`, `from = contributor, to = work. Roles join with +, scale with * or /: ${roleNames.slice(0, 9).join(", ")}…`)}`;
  return `<p class="error full">Unknown relation kind.</p>`;
}

export function openRelationEditor(relation = null, action) {
  if (!S.currentEntryData) return;
  const entryId = S.currentEntryData.entry.id;
  const fields = { ...(relation?.params || {}) };
  fields.kind = relation?.kind || "contains";
  fields.from_entry = relation?.from || entryId;
  fields.to_entry = relation?.to || "";
  const titleOf = (id) => (id === entryId ? S.currentEntryData.entry.title : id && relation?.other?.id === id ? relation.other.title : "");
  const body = `
  ${relation ? "" : `<p class="form-note editor-intro">The relation's kind already implies its transform under DAH_standards — no separate scalar/regional/transport choice to make.</p>`}
  <div class="form-grid">
    ${selectField(fields, "kind", "relation kind", relationKinds, fields.kind)}
    ${entryPickerField("from_entry", "from entry", fields.from_entry, titleOf(fields.from_entry))}
    ${entryPickerField("to_entry", "to entry", fields.to_entry, titleOf(fields.to_entry))}
    <div id="relation-kind-fields" class="form-grid full">${relationKindFields(fields.kind, fields)}</div>
  </div>`;
  const refresh = async (message) => {
    await refreshEntry(entryId);
    showToast(message);
  };
  const host = relation ? action.closest(".relation-row") || action : action.closest(".section-actions") || action;
  const editor = showEditor(
    host,
    relation ? "Edit relation" : "Add relation",
    body,
    async (payload) => {
      const path = relation ? `/api/v1/entries/${encodeURIComponent(entryId)}/relations/${encodeURIComponent(relation.id)}` : `/api/v1/entries/${encodeURIComponent(entryId)}/relations`;
      await sendJson(path, relation ? "PUT" : "POST", payload);
      await refresh(relation ? "Relation saved" : "Relation added");
    },
    relation ? async () => {
      await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/relations/${encodeURIComponent(relation.id)}`, "DELETE");
      await refresh("Relation deleted");
    } : null,
  );
  bindEntryPickers(editor);
  const kindSelect = editor.querySelector('select[name="kind"]');
  kindSelect?.addEventListener("change", () => {
    const target = editor.querySelector("#relation-kind-fields");
    if (target instanceof HTMLElement && kindSelect instanceof HTMLSelectElement) {
      target.innerHTML = relationKindFields(kindSelect.value, {});
      bindRangeOutputs(target);
    }
  });
}

// What a merge plan moves and drops, one line per non-empty part.
export function mergeSummary(plan) {
  const count = (items, one, many = `${one}s`) => `${items.length} ${items.length === 1 ? one : many}`;
  return [
    plan.impacts.length && `move ${count(plan.impacts, "impact")}`,
    plan.relations.length && `move ${count(plan.relations, "relation")}`,
    plan.members.length && `move ${count(plan.members, "shared-impact share")}${plan.combined_members.length ? ` (${plan.combined_members.length} added to the kept entry's own share)` : ""}`,
    plan.dropped_relations.length && `drop ${count(plan.dropped_relations, "relation")} between the two`,
    plan.waivers.length && `move waivers: ${plan.waivers.join(", ")}`,
    plan.duplicate_waivers.length && `keep the kept entry's waivers: ${plan.duplicate_waivers.join(", ")}`,
    plan.progress_moved && "move progress",
    plan.kind && `set kind to ${plan.kind}`,
  ].filter(Boolean);
}

// Merges this entry into another: everything on it moves over as is
// (impacts are not deduplicated), and this entry goes away.
// The entry's title, typed or picked from the names its store knows.
// Saving the store's own title is a reset: refreshes follow the store again.
export function openRenameEditor(action) {
  if (!S.currentEntryData) return;
  const entry = S.currentEntryData.entry;
  const titlePath = `/api/v1/entries/${encodeURIComponent(entry.id)}/title`;
  let storeTitle = null;
  const body = `
  <div class="form-grid">
    ${field("title", `<input name="title" type="text" value="${escapeHtml(entry.title)}" required autocomplete="off">`)}
  </div>
  <div class="kind-chips rename-aliases" aria-label="names the store knows"><span class="form-note">Loading store names…</span></div>
  ${S.currentEntryData.title_renamed ? `<button class="button" type="button" data-reset-title>reset to store name</button>` : ""}`;
  const resetTitle = async () => {
    await sendJson(`${titlePath}/refresh`, "POST", { reset: true });
    await renderEntry(entry.id, { quiet: true });
    showToast("Title reset to the store's");
  };
  const editor = showEditor(action.closest(".header-actions") || action, "Rename entry", body, async (payload) => {
    if (storeTitle !== null && payload.title.trim() === storeTitle) return resetTitle();
    await sendJson(titlePath, "PUT", { title: payload.title });
    await renderEntry(entry.id, { quiet: true });
    showToast("Entry renamed");
  });
  const input = editor?.querySelector('input[name="title"]');
  const aliases = editor?.querySelector(".rename-aliases");
  if (!(input instanceof HTMLInputElement) || !(aliases instanceof HTMLElement)) return;
  input.focus();
  input.select();
  const markChosen = () => aliases.querySelectorAll(".kind-chip").forEach((chip) => {
    chip.dataset.state = chip.textContent === input.value.trim() ? "include" : "";
  });
  input.addEventListener("input", markChosen);
  editor.querySelector("[data-reset-title]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await resetTitle();
      editor.remove();
    } catch (reason) {
      const error = editor.querySelector(".form-error");
      if (error instanceof HTMLElement) {
        error.hidden = false;
        error.textContent = reason?.message || String(reason);
      }
      button.disabled = false;
    }
  });
  sendJson(`/api/v1/entries/${encodeURIComponent(entry.id)}/names`, "GET").then((names) => {
    storeTitle = names.store_title;
    aliases.innerHTML = names.aliases.length
      ? names.aliases.map((name) => `<button class="kind-chip" type="button" title="use this name">${escapeHtml(name)}</button>`).join("")
      : `<span class="form-note">${escapeHtml(names.store_error || "The store has no names for this entry.")}</span>`;
    aliases.querySelectorAll(".kind-chip").forEach((chip) => chip.addEventListener("click", () => {
      input.value = chip.textContent;
      markChosen();
      input.focus();
    }));
    markChosen();
  }).catch((reason) => {
    aliases.innerHTML = `<span class="form-note">${escapeHtml(reason?.message || String(reason))}</span>`;
  });
}

// Takes the store's current title, unless the entry was renamed in NRS.
export async function refreshTitle(action) {
  if (!S.currentEntryData) return;
  const { id, title: before } = S.currentEntryData.entry;
  action.disabled = true;
  try {
    const names = await sendJson(`/api/v1/entries/${encodeURIComponent(id)}/title/refresh`, "POST", {});
    await renderEntry(id, { quiet: true });
    showToast(names.renamed ? `Kept the rename; the store calls it "${names.store_title}"` : names.title === before ? "Title already matches the store" : "Title updated from the store");
  } catch (reason) {
    showToast(reason?.message || String(reason), "error");
    action.disabled = false;
  }
}

export function openMergeEditor(action) {
  if (!S.currentEntryData) return;
  const entry = S.currentEntryData.entry;
  const body = `
  <p class="form-note editor-intro">Everything on <strong>${escapeHtml(entry.title)}</strong> moves to the entry you pick, which keeps its own binding and title; this entry is then removed. Impacts are kept as they are, so remove any that now repeat afterwards.</p>
  <div class="form-grid">
    ${entryPickerField("into", "merge into", "", "")}
    ${field("note", `<input name="note" type="text" placeholder="why (optional)">`)}
  </div>`;
  const editor = showEditor(action.closest(".header-actions") || action, "Merge entry", body, async (payload) => {
    const path = `/api/v1/entries/${encodeURIComponent(entry.id)}/merge`;
    const request = { into: payload.into, note: payload.note || null };
    const plan = await sendJson(path, "POST", { ...request, apply: false });
    if (plan.conflicts.length) throw new Error(plan.conflicts.join("; "));
    const lines = mergeSummary(plan);
    const question = `Merge "${plan.from.title_cache || plan.from.id}" into "${plan.into.title_cache || plan.into.id}"?\n\n${lines.length ? lines.map((line) => `• ${line}`).join("\n") : "Nothing else names this entry."}`;
    if (!confirm(question)) throw new Error("merge cancelled");
    await sendJson(path, "POST", { ...request, apply: true });
    showToast("Entries merged");
    navigate(pathForEntry(plan.into.id));
  });
  if (editor) bindEntryPickers(editor);
}
