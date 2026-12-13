// @ts-check
import { app, S } from "./state.js";
import { kindTag } from "./consts.js";
import { refreshEntry } from "./editors.js";
import { field } from "./forms.js";
import { formatPercent } from "./relations.js";
import { escapeHtml, getJson, sendJson, showToast } from "./util.js";

export const splitColors = ["var(--brass)", "var(--verdigris)", "var(--cobalt)", "var(--heather)", "var(--oxblood)", "var(--kind-anime)", "var(--kind-album)", "var(--kind-track)"];

export function memberTitle(member) {
  return member.entry?.title || member.id;
}

/**
 * Tree editor for a shared impact's split. A group divides its own amount
 * among its children by one rule: explicit fractions (any rest unassigned),
 * even parts, or weights. A member's share of the impact is the product of
 * portions down its path. One level is shown at a time; groups open with a
 * breadcrumb back. Saving sends the whole tree.
 */
export function splitPortions(group) {
  const children = group.children;
  if (group.rule === "explicit") return children.map((child) => Number(child.share) || 0);
  if (group.rule === "even") return children.map(() => 1 / Math.max(1, children.length));
  const total = children.reduce((sum, child) => sum + (Number(child.weight) || 0), 0);
  return children.map((child) => (total > 0 ? (Number(child.weight) || 0) / total : 0));
}

export function formatShare(value) {
  return value >= 0.1 || value === 0 ? value.toFixed(2) : value.toFixed(4);
}

export function bindSplitTree(container, { split, members, entryId, onSave, sourceOptions = null }) {
  const original = JSON.stringify(split);
  let tree = JSON.parse(original);
  let path = [];
  let filter = "";
  let showAll = false;
  let selected = new Set();
  const titles = new Map(members.map((member) => [member.id, member.entry?.title || member.id]));
  const whole = sourceOptions ? "all sources" : "whole impact";
  const amountText = sourceOptions ? formatPercent : formatShare;
  const shareScale = sourceOptions ? 100 : 1;
  const nodeAt = (at) => at.reduce((node, index) => node.children[index], tree);
  const current = () => nodeAt(path);
  const amountAt = (at) => {
    let amount = 1;
    let node = tree;
    for (const index of at) {
      amount *= splitPortions(node)[index];
      node = node.children[index];
    }
    return amount;
  };
  const nameOf = (node) => node.type === "member" ? (titles.get(node.entry) || node.entry) : (node.label || `${node.rule} group`);
  const countOf = (node) => node.type === "member" ? 1 : node.children.reduce((sum, child) => sum + countOf(child), 0);
  const entriesOf = (node, out = new Set()) => {
    if (node.type === "member") out.add(node.entry);
    else node.children.forEach((child) => entriesOf(child, out));
    return out;
  };
  const round = (value) => Math.round(value * 10000) / 10000;
  const resetView = () => {
    selected = new Set();
    filter = "";
    showAll = false;
  };
  const addMember = (id, title, share = 0) => {
    if (entriesOf(tree).has(id)) {
      showToast("That entry is already in the split", "error");
      return;
    }
    const group = current();
    titles.set(id, title || id);
    const weights = group.children.map((child) => Number(child.weight) || 0);
    const mean = weights.length ? weights.reduce((a, b) => a + b, 0) / weights.length : 1;
    group.children.push({ type: "member", entry: id, share, weight: mean || 1 });
    render();
  };

  const render = () => {
    const group = current();
    const showSplit = !sourceOptions || group.children.length > 0;
    const count = countOf(group);
    const unit = sourceOptions ? (count === 1 ? "source" : "sources") : (count === 1 ? "entry" : "entries");
    const portions = splitPortions(group);
    const amount = amountAt(path);
    const assigned = group.rule === "explicit" ? portions.reduce((a, b) => a + b, 0) : 1;
    const crumbs = [`<button type="button" class="link-button" data-crumb="0">${whole}</button>`];
    path.forEach((_, depth) => crumbs.push(`<button type="button" class="link-button" data-crumb="${depth + 1}">${escapeHtml(nameOf(nodeAt(path.slice(0, depth + 1))))}</button>`));
    const needle = filter.trim().toLowerCase();
    const rows = group.children
      .map((child, index) => ({ child, index }))
      .filter(({ child }) => !needle || nameOf(child).toLowerCase().includes(needle));
    const visible = showAll || needle ? rows : rows.slice(0, 15);
    let left = 0;
    const segments = group.children.map((child, index) => {
      const width = portions[index];
      const markup = `<span class="split-seg${child.type === "member" && child.entry === entryId ? " current" : ""}${child.type === "group" ? " group" : ""}" data-seg="${index}" style="left:${left * 100}%;width:${width * 100}%;background:${splitColors[index % splitColors.length]}" title="${escapeHtml(nameOf(child))} ${amountText(width)}"></span>`;
      left += width;
      return markup;
    }).join("");
    let edge = 0;
    const handles = group.rule === "explicit" ? group.children.map((_, index) => {
      edge += portions[index];
      return `<span class="split-handle" data-handle="${index}" role="slider" tabindex="0" aria-label="boundary ${index + 1}" style="left:${edge * 100}%"></span>`;
    }).join("") : "";
    const valueField = (child, index) => {
      if (group.rule === "explicit") return `<span class="split-value"><input type="text" inputmode="decimal" data-share="${index}" value="${round((Number(child.share) || 0) * shareScale)}" aria-label="${sourceOptions ? "share in percent" : "share from 0 to 1"}">${sourceOptions ? '<span aria-hidden="true">%</span>' : ""}</span>`;
      if (group.rule === "weighted") return `<span class="split-value"><input type="text" inputmode="decimal" data-weight="${index}" value="${round(Number(child.weight) || 0)}" aria-label="relative weight"></span>`;
      return `<span class="dim split-equal">equal</span>`;
    };
    const ruleNames = { explicit: "explicit shares", even: "evenly", weighted: "by weight" };
    container.innerHTML = `<div class="split-editor">
      ${path.length ? `<nav class="split-crumbs">${crumbs.join('<span class="dim"> › </span>')}</nav>` : ""}
      ${showSplit ? `<div class="split-head">
        <label class="split-rule">split <select data-rule>${Object.entries(ruleNames).map(([rule, label]) => `<option value="${rule}" ${rule === group.rule ? "selected" : ""}>${label}</option>`).join("")}</select></label>
        ${path.length ? `<label class="split-label">label <input data-label value="${escapeHtml(group.label || "")}" placeholder="${escapeHtml(group.rule)} group"></label>` : ""}
        <span class="dim split-worth">${path.length ? `<span class="mono">${amountText(amount)}</span> of ${whole} · ` : ""}${count} ${unit}</span>
      </div>
      <div class="split-bar editable" data-split-bar>${segments}${handles}</div>` : ""}
      ${group.children.length > 10 ? `<input class="split-filter" type="search" data-filter placeholder="filter ${group.children.length} parts…" value="${escapeHtml(filter)}">` : ""}
      <div class="split-legend">${visible.map(({ child, index }) => `<div class="split-row tree">
        <input type="checkbox" data-select="${index}" ${selected.has(index) ? "checked" : ""} aria-label="select">
        <span class="split-swatch" style="background:${splitColors[index % splitColors.length]}"></span>
        <span class="split-name">${child.type === "group" ? `<button type="button" class="link-button" data-open="${index}">${escapeHtml(nameOf(child))} ›</button> <small class="dim">${escapeHtml(ruleNames[child.rule])} · ${countOf(child)}</small>` : sourceOptions ? `<button type="button" class="link-button" data-edit-source="${index}" title="Edit credit settings">${escapeHtml(nameOf(child))}</button>` : `${escapeHtml(nameOf(child))}${child.entry === entryId ? ' <small class="dim">(this entry)</small>' : ""}`}</span>
        ${valueField(child, index)}
        <span class="mono dim split-eff" data-eff="${index}" title="share of ${whole}">${amountText(amount * portions[index])}</span>
        ${child.type === "group" ? `<button type="button" class="link-button" data-ungroup="${index}">ungroup</button>` : `<button type="button" class="chip-x" data-remove="${index}" aria-label="remove">×</button>`}
      </div>`).join("")}</div>
      ${visible.length < rows.length ? `<button type="button" class="link-button" data-show-all>show all ${rows.length}</button>` : ""}
      <div class="split-tools">
        <span class="split-add"><input type="search" data-add placeholder="${sourceOptions ? "add a source…" : "add an entry…"}" autocomplete="off"><span class="split-results" data-results></span></span>
        ${showSplit ? `<button class="link-button" type="button" data-group-selected ${selected.size ? "" : "disabled"}>group selected</button>` : ""}
        ${showSplit && group.rule === "explicit" ? `${!sourceOptions || group.children.length > 1 ? '<button class="link-button" type="button" data-split-even>split evenly</button>' : ""}<button class="link-button" type="button" data-split-normalize>${sourceOptions ? "fill to 100%" : "normalize to 1"}</button>${!sourceOptions && assigned < .9995 && group.children.some((child) => child.type === "member" && child.entry === entryId) ? '<button class="link-button" type="button" data-split-give-rest title="add the unassigned rest to this entry\'s share">give rest to this entry</button>' : ""}` : ""}
      </div>
      <div class="split-footer">
        <span class="split-total" data-split-total>${showSplit && group.rule === "explicit" ? `assigned <span class="mono">${amountText(assigned)}</span>${assigned < .9995 ? ` · unassigned <span class="mono">${amountText(1 - assigned)}</span>` : ""}` : ""}</span>
        <span class="split-save" ${JSON.stringify(tree) === original ? "hidden" : ""}><button class="link-button" type="button" data-split-reset>reset split</button>${onSave ? '<button class="button primary" type="button" data-split-save>save split</button>' : ""}</span>
      </div>
    </div>`;
    bind();
    sourceOptions?.onChange(tree);
  };

  // While dragging or typing, only positions and numbers move.
  const paint = () => {
    const group = current();
    const portions = splitPortions(group);
    const amount = amountAt(path);
    let left = 0;
    portions.forEach((portion, index) => {
      const seg = container.querySelector(`[data-seg="${index}"]`);
      if (seg instanceof HTMLElement) {
        seg.style.left = `${left * 100}%`;
        seg.style.width = `${portion * 100}%`;
      }
      left += portion;
      const handle = container.querySelector(`[data-handle="${index}"]`);
      if (handle instanceof HTMLElement) handle.style.left = `${left * 100}%`;
      const input = container.querySelector(`[data-share="${index}"]`);
      if (input instanceof HTMLInputElement && document.activeElement !== input) input.value = String(round(portion * shareScale));
      const eff = container.querySelector(`[data-eff="${index}"]`);
      if (eff) eff.textContent = amountText(amount * portion);
    });
    const total = container.querySelector("[data-split-total]");
    if (total && group.rule === "explicit") total.innerHTML = `assigned <span class="mono">${amountText(left)}</span>${left < .9995 ? ` · unassigned <span class="mono">${amountText(1 - left)}</span>` : ""}`;
    const save = container.querySelector(".split-save");
    if (save instanceof HTMLElement) save.hidden = JSON.stringify(tree) === original;
  };

  // Switching a group's rule keeps every child's current portion.
  const setRule = (group, rule) => {
    const portions = splitPortions(group);
    group.children.forEach((child, index) => {
      child.share = portions[index];
      child.weight = portions[index];
    });
    group.rule = rule;
  };

  let searchTimer = 0;
  const bind = () => {
    const group = current();
    container.querySelectorAll("[data-crumb]").forEach((button) => button.addEventListener("click", () => {
      path = path.slice(0, Number(button.dataset.crumb));
      resetView();
      render();
    }));
    container.querySelector("[data-rule]")?.addEventListener("change", (event) => {
      setRule(group, event.target.value);
      render();
    });
    container.querySelector("[data-label]")?.addEventListener("input", (event) => {
      group.label = event.target.value.trim() || undefined;
      paint();
    });
    container.querySelector("[data-filter]")?.addEventListener("input", (event) => {
      filter = event.target.value;
      const caret = event.target.selectionStart;
      render();
      const field = container.querySelector("[data-filter]");
      if (field instanceof HTMLInputElement) {
        field.focus();
        field.setSelectionRange(caret, caret);
      }
    });
    container.querySelector("[data-show-all]")?.addEventListener("click", () => {
      showAll = true;
      render();
    });
    container.querySelectorAll("[data-open]").forEach((button) => button.addEventListener("click", () => {
      path = [...path, Number(button.dataset.open)];
      resetView();
      render();
    }));
    container.querySelectorAll("[data-edit-source]").forEach((button) => button.addEventListener("click", () => {
      const child = group.children[Number(button.dataset.editSource)];
      sourceOptions?.onEdit(child.entry, nameOf(child));
    }));
    container.querySelectorAll("[data-select]").forEach((box) => box.addEventListener("change", () => {
      const index = Number(box.dataset.select);
      if (box.checked) selected.add(index);
      else selected.delete(index);
      const button = container.querySelector("[data-group-selected]");
      if (button instanceof HTMLButtonElement) button.disabled = selected.size < 1;
    }));
    container.querySelectorAll("[data-share]").forEach((input) => {
      const index = Number(input.dataset.share);
      input.addEventListener("input", () => {
        const others = splitPortions(group).reduce((a, b) => a + b, 0) - (Number(group.children[index].share) || 0);
        const value = Number(input.value.trim().replace(/%$/, "")) / shareScale;
        if (!Number.isFinite(value)) return;
        group.children[index].share = Math.max(0, Math.min(value, 1 - others));
        paint();
      });
      input.addEventListener("blur", () => { input.value = String(round(group.children[index].share * shareScale)); });
    });
    container.querySelectorAll("[data-weight]").forEach((input) => input.addEventListener("input", () => {
      const value = Number(input.value);
      if (!Number.isFinite(value) || value < 0) return;
      group.children[Number(input.dataset.weight)].weight = value;
      paint();
    }));
    container.querySelectorAll("[data-remove]").forEach((button) => button.addEventListener("click", () => {
      if (!sourceOptions && countOf(tree) <= 1) {
        showToast("A shared impact needs at least one entry; delete the impact instead", "error");
        return;
      }
      group.children.splice(Number(button.dataset.remove), 1);
      // A group left empty goes away with its last member.
      while (path.length && current().children.length === 0) {
        const index = path[path.length - 1];
        path = path.slice(0, -1);
        current().children.splice(index, 1);
      }
      selected = new Set();
      render();
    }));
    container.querySelectorAll("[data-ungroup]").forEach((button) => button.addEventListener("click", () => {
      const index = Number(button.dataset.ungroup);
      const inner = group.children[index];
      const innerPortions = splitPortions(inner);
      const innerTotal = innerPortions.reduce((total, portion) => total + portion, 0);
      if ((group.rule === "even" && inner.children.length !== 1) || (group.rule !== "explicit" && innerTotal < 1 - 1e-9)) {
        setRule(group, "explicit");
      }
      const lifted = inner.children.map((child, i) => ({
        ...child,
        share: (Number(inner.share) || 0) * innerPortions[i],
        weight: (Number(inner.weight) || 0) * innerPortions[i],
      }));
      group.children.splice(index, 1, ...lifted);
      selected = new Set();
      render();
    }));
    container.querySelector("[data-group-selected]")?.addEventListener("click", () => {
      const indices = [...selected].sort((a, b) => a - b);
      if (!indices.length) return;
      if (group.rule === "even" && indices.length > 1) setRule(group, "explicit");
      const portions = splitPortions(group);
      const sum = indices.reduce((total, index) => total + portions[index], 0);
      const inner = sum > 0 ? (index) => portions[index] / sum : () => 0;
      const node = {
        type: "group",
        rule: indices.every((i) => portions[i] === portions[indices[0]]) ? "even" : "weighted",
        share: sum,
        weight: indices.reduce((total, index) => total + (Number(group.children[index].weight) || 0), 0),
        children: indices.map((index) => ({ ...group.children[index], share: inner(index), weight: inner(index) })),
      };
      for (const index of [...indices].reverse()) group.children.splice(index, 1);
      group.children.splice(indices[0], 0, node);
      selected = new Set();
      render();
    });
    container.querySelector("[data-split-even]")?.addEventListener("click", () => {
      const assigned = splitPortions(group).reduce((a, b) => a + b, 0);
      group.children.forEach((child) => child.share = assigned / group.children.length);
      render();
    });
    container.querySelector("[data-split-give-rest]")?.addEventListener("click", () => {
      const rest = 1 - splitPortions(group).reduce((a, b) => a + b, 0);
      const own = group.children.find((child) => child.type === "member" && child.entry === entryId);
      if (!own || rest <= 0) return;
      own.share = (Number(own.share) || 0) + rest;
      render();
    });
    container.querySelector("[data-split-normalize]")?.addEventListener("click", () => {
      const assigned = splitPortions(group).reduce((a, b) => a + b, 0);
      if (assigned <= 0) return;
      group.children.forEach((child) => child.share = (Number(child.share) || 0) / assigned);
      render();
    });
    const add = container.querySelector("[data-add]");
    const results = container.querySelector("[data-results]");
    add?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      results?.querySelector("[data-pick]")?.click();
    });
    add?.addEventListener("input", () => {
      clearTimeout(searchTimer);
      const query = add.value.trim();
      if (!query) {
        if (results) results.innerHTML = "";
        return;
      }
      searchTimer = setTimeout(async () => {
        try {
          const found = await getJson(`/api/v1/entries?q=${encodeURIComponent(query)}&limit=8`);
          if (!results?.isConnected || add.value.trim() !== query) return;
          results.innerHTML = found.entries.filter((entry) => entry.id !== sourceOptions?.work).map((entry) => `<button type="button" class="split-result" data-pick="${escapeHtml(entry.id)}" data-title="${escapeHtml(entry.title)}">${escapeHtml(entry.title)} ${kindTag(entry.kind)}</button>`).join("") || `<span class="dim">no match</span>`;
          results.querySelectorAll("[data-pick]").forEach((pick) => pick.addEventListener("click", () => {
            addMember(pick.dataset.pick, pick.dataset.title, sourceOptions && !tree.children.length ? 1 : 0);
          }));
        } catch (error) {
          showToast(error?.message || String(error), "error");
        }
      }, 200);
    });
    const bar = container.querySelector("[data-split-bar]");
    container.querySelectorAll("[data-handle]").forEach((handle) => {
      if (!(handle instanceof HTMLElement) || !(bar instanceof HTMLElement)) return;
      const index = Number(handle.dataset.handle);
      // Boundary `index` sits after child `index`; it trades between that
      // child and the next, or the last child and the unassigned rest.
      const move = (at) => {
        const portions = splitPortions(group);
        const lower = portions.slice(0, index).reduce((a, b) => a + b, 0);
        const upper = index < portions.length - 1 ? lower + portions[index] + portions[index + 1] : 1;
        const boundary = Math.min(upper, Math.max(lower, Math.round(at * 100) / 100));
        if (index < portions.length - 1) group.children[index + 1].share = upper - boundary;
        group.children[index].share = boundary - lower;
        paint();
      };
      handle.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        handle.setPointerCapture(event.pointerId);
        const onMove = (moveEvent) => {
          const rect = bar.getBoundingClientRect();
          move((moveEvent.clientX - rect.left) / rect.width);
        };
        const onUp = () => {
          handle.removeEventListener("pointermove", onMove);
          handle.removeEventListener("pointerup", onUp);
        };
        handle.addEventListener("pointermove", onMove);
        handle.addEventListener("pointerup", onUp);
      });
      handle.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const step = event.shiftKey ? .1 : .01;
        const edgeAt = splitPortions(group).slice(0, index + 1).reduce((a, b) => a + b, 0);
        move(edgeAt + (event.key === "ArrowRight" ? step : -step));
      });
    });
    container.querySelector("[data-split-reset]")?.addEventListener("click", () => {
      tree = JSON.parse(original);
      path = [];
      resetView();
      render();
    });
    container.querySelector("[data-split-save]")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      if (button instanceof HTMLButtonElement) button.disabled = true;
      try {
        await onSave(tree);
      } catch (error) {
        if (button instanceof HTMLButtonElement) button.disabled = false;
        showToast(error?.message || String(error), "error");
      }
    });
  };
  render();
  return { addMember, getTree: () => tree };
}

/** Each shared impact's "details & edit" carries its split editor. */
export function bindInlineSplits(data) {
  app.querySelectorAll("[data-inline-split]").forEach((container) => {
    if (!(container instanceof HTMLElement)) return;
    const impact = data.impacts.find((item) => item.id === container.dataset.inlineSplit);
    if (impact?.shared?.split) bindSplitTree(container, {
      split: impact.shared.split,
      members: impact.shared.members,
      entryId: data.entry.id,
      onSave: async (split) => {
        await sendJson(`/api/v1/entries/${encodeURIComponent(data.entry.id)}/impacts/${encodeURIComponent(impact.id)}/shares`, "PUT", { split });
        await refreshEntry(data.entry.id, { keepEditorFor: impact.id });
        showToast("Split saved");
      },
    });
  });
}
