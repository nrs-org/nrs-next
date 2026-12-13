// @ts-check
import { app, S } from "./state.js";
import { entryKinds, kindSelect } from "./consts.js";
import { bindRangeOutputs, refreshEntry, showEditor } from "./editors.js";
import { bindEmotionSplits, field, formatDurationInput, impactKindField, impactKindFields } from "./forms.js";
import { escapeHtml, sendJson, showToast } from "./util.js";

export const progressBasisCache = new Map();

/** What the stores say for this entry's progress (length, episodes). */
export function progressBasis(entryId) {
  if (!progressBasisCache.has(entryId)) {
    progressBasisCache.set(entryId, fetch(`/api/v1/entries/${encodeURIComponent(entryId)}/progress-basis`)
      .then((response) => (response.ok ? response.json() : {}))
      .catch(() => ({})));
  }
  return progressBasisCache.get(entryId);
}

/**
 * Progress fields default to the store's values (as the importer does for
 * XML that leaves them out): blank fields are filled, and a field that
 * differs from the store shows the store's value with a "use" link.
 */
export async function bindProgressBasis(root, entryId, kind = root.closest(".impact-form")?.querySelector('select[name="kind"]')?.value) {
  const targets = {
    music_consumed_progress: [["duration_minutes", "length_minutes", formatDurationInput]],
    anime_consumed: [
      ["episodes", "episodes", (value) => String(value)],
      ["episode_duration_minutes", "episode_minutes", formatDurationInput],
    ],
  }[kind];
  if (!targets) return;
  const basis = await progressBasis(entryId);
  // A TV episode counts 20 minutes (OP/ED excluded), not the store's length.
  const tvDefault = basis?.store_episode_minutes == null || basis.episode_minutes !== basis.store_episode_minutes;
  for (const [name, key, format] of targets) {
    const source = key === "episode_minutes" && tvDefault
      ? (basis?.store_episode_minutes != null ? `TV default · store ${formatDurationInput(basis.store_episode_minutes)} incl. OP/ED` : "TV default")
      : "from store";
    const input = root.querySelector(`input[name="${name}"]`);
    const value = basis?.[key];
    if (!(input instanceof HTMLInputElement) || value == null) continue;
    const stored = format(value);
    if (!input.value.trim()) input.value = stored;
    const hint = document.createElement("small");
    hint.className = "store-hint";
    const sync = () => {
      const same = input.value.trim() === stored || Math.abs(Number(input.value) - Number(stored)) < 1e-6;
      hint.innerHTML = same
        ? escapeHtml(source)
        : `${escapeHtml(source)}: ${escapeHtml(stored)} <button class="link-button" type="button">use</button>`;
      hint.querySelector("button")?.addEventListener("click", () => {
        input.value = stored;
        sync();
      });
    };
    input.addEventListener("input", sync);
    input.closest(".form-field")?.append(hint);
    sync();
  }
}

/** A `checks` rule's name without the `dah-` prefix. */
export function ruleLabel(rule) {
  return rule.replace(/^dah-/, "");
}

/**
 * The entry's profile (the impacts its kind is expected to carry) as a
 * row of slots, the rules it breaks, and the waivers excusing it.
 */
export function profileCheckMarkup(checks) {
  if (!checks.profile.length && !checks.issues.length && !checks.waivers.length) return "";
  const missing = new Set(checks.issues.map((issue) => issue.slot).filter(Boolean));
  const slot = (item) => {
    const state = item.count ? "filled" : item.waived ? "waived" : missing.has(item.kind) ? "missing" : !item.rule ? "optional" : "owed-later";
    const mark = { filled: "✓", waived: "⊘", missing: "✗", optional: "+", "owed-later": "·" }[state];
    const title = {
      filled: `${item.count} impact${item.count === 1 ? "" : "s"}`,
      waived: `waived: ${item.rule}`,
      missing: item.via_progress ? "missing — follows progress" : "missing",
      optional: "optional",
      "owed-later": "not owed until finished",
    }[state];
    return `<span class="profile-slot" data-state="${state}" title="${escapeHtml(title)}">${mark} ${escapeHtml(item.label)}${item.count > 1 ? `<small>${item.count}</small>` : ""}</span>`;
  };
  const fillable = checks.profile.filter((item) => !item.via_progress && !item.count && !item.waived);
  const needsProgress = checks.profile.some((item) => item.via_progress && missing.has(item.kind));
  const issues = checks.issues.map((issue) => `<li data-state="issue"><span class="rule-name">${escapeHtml(ruleLabel(issue.rule))}</span> ${escapeHtml(issue.message)}
    <button class="link-button" type="button" data-waive="${escapeHtml(issue.rule)}">waive</button></li>`);
  const waivers = checks.waivers.map((waiver) => {
    const note = !waiver.checked ? "legacy rule, not checked here" : waiver.unused ? "no longer needed" : "";
    return `<li data-state="${waiver.checked && !waiver.unused ? "waived" : "stale"}"><span class="rule-name">${escapeHtml(ruleLabel(waiver.rule))}</span> waived${waiver.reason ? ` — ${escapeHtml(waiver.reason)}` : ""}${note ? ` <small>(${note})</small>` : ""}
      <button class="link-button" type="button" data-unwaive="${escapeHtml(waiver.rule)}">remove</button></li>`;
  });
  return `<div class="profile-check" data-complete="${checks.issues.length ? "false" : "true"}">
    ${checks.profile.length ? `<div class="profile-slots"><span class="profile-caption">profile</span>${checks.profile.map(slot).join("")}</div>` : ""}
    ${issues.length || waivers.length ? `<ul class="check-list">${issues.join("")}${waivers.join("")}</ul>` : ""}
    ${fillable.length || needsProgress ? `<div class="profile-actions">
      ${fillable.length ? `<button class="button primary" type="button" data-action="fill-profile">fill profile <small>${fillable.map((item) => escapeHtml(item.label.toLowerCase())).join(" · ")}</small></button>` : ""}
      ${needsProgress ? `<button class="button" type="button" data-action="goto-progress">set progress</button>` : ""}
    </div>` : ""}
  </div>`;
}

/** Fields of one profile slot's fieldset, as the kind editor submits them. */
export function slotPayload(fieldset) {
  const payload = { kind: fieldset.getAttribute("data-slot") || "" };
  fieldset.querySelectorAll("[name]").forEach((input) => {
    if (!(input instanceof HTMLInputElement || input instanceof HTMLSelectElement || input instanceof HTMLTextAreaElement)) return;
    if (input instanceof HTMLInputElement && input.type === "checkbox" && !input.checked) return;
    payload[input.name] = input.value;
  });
  return payload;
}

/**
 * One form for every profile slot still empty: required ones open,
 * optional ones behind a checkbox. Saved together by `profile_fill`.
 */
export function openProfileEditor(data, action) {
  const entryId = data.entry.id;
  const slots = data.checks.profile.filter((item) => !item.via_progress && !item.count && !item.waived);
  const body = `<p class="form-note editor-intro">Every ${escapeHtml(entryKinds[data.entry.kind] || data.entry.kind)} gets these. Each section saves as its own impact.</p>
    ${slots.map((item) => {
      const fields = { source: entryId, ...Object.fromEntries(item.defaults) };
      const included = item.rule != null;
      return `<fieldset class="profile-fieldset" data-slot="${escapeHtml(item.kind)}" ${included ? "" : "disabled"}>
        <legend><label><input type="checkbox" data-include ${included ? "checked" : ""}> ${escapeHtml(item.label)}${item.rule ? "" : ' <small class="dim">optional</small>'}</label></legend>
        <div class="form-grid">${impactKindFields(item.kind, fields)}</div>
      </fieldset>`;
    }).join("")}`;
  const editor = showEditor(action.closest(".profile-check") || action, "Fill profile", body, async () => {
    const impacts = [...editor.querySelectorAll(".profile-fieldset")]
      .filter((fieldset) => fieldset instanceof HTMLFieldSetElement && !fieldset.disabled)
      .map(slotPayload);
    if (!impacts.length) throw new Error("nothing selected");
    await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/profile`, "POST", { impacts });
    await refreshEntry(entryId);
    showToast(`${impacts.length} impact${impacts.length === 1 ? "" : "s"} added`);
  });
  if (!editor) return;
  editor.querySelectorAll(".profile-fieldset").forEach((fieldset) => {
    if (!(fieldset instanceof HTMLFieldSetElement)) return;
    // The checkbox sits in the legend, which a disabled fieldset leaves
    // enabled.
    const include = fieldset.querySelector("[data-include]");
    include?.addEventListener("change", () => {
      fieldset.disabled = !(include instanceof HTMLInputElement && include.checked);
    });
    const grid = fieldset.querySelector(".form-grid");
    if (grid instanceof HTMLElement) bindProgressBasis(grid, entryId, fieldset.getAttribute("data-slot") || "");
  });
}

export function openWaiverEditor(data, rule, action) {
  const entryId = data.entry.id;
  const body = `<p class="form-note editor-intro">Stop flagging <span class="mono">${escapeHtml(rule)}</span> on this entry.</p>
    ${field("why", `<input name="reason" type="text" placeholder="e.g. no visuals to speak of">`)}`;
  showEditor(action.closest(".profile-check") || action, "Waive rule", body, async (payload) => {
    await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/waivers/${encodeURIComponent(rule)}`, "PUT", { reason: payload.reason || null });
    await refreshEntry(entryId);
    showToast(`${ruleLabel(rule)} waived`);
  });
}

export function bindProfileCheck(data) {
  const panel = app.querySelector(".profile-check");
  if (!(panel instanceof HTMLElement)) return;
  panel.addEventListener("click", async (event) => {
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    if (!(target instanceof HTMLButtonElement) || !panel.contains(target)) return;
    const action = target.getAttribute("data-action");
    if (action === "fill-profile") openProfileEditor(data, target);
    else if (action === "goto-progress") app.querySelector("[data-progress]")?.scrollIntoView({ behavior: "smooth", block: "start" });
    else if (target.hasAttribute("data-waive")) openWaiverEditor(data, target.getAttribute("data-waive") || "", target);
    else if (target.hasAttribute("data-unwaive")) {
      const rule = target.getAttribute("data-unwaive") || "";
      try {
        await sendJson(`/api/v1/entries/${encodeURIComponent(data.entry.id)}/waivers/${encodeURIComponent(rule)}`, "DELETE");
        await refreshEntry(data.entry.id);
        showToast(`${ruleLabel(rule)} checked again`);
      } catch (error) {
        showToast(error?.message || String(error), "error");
      }
    }
  });
}

export function openImpactEditor(impact = null, action) {
  if (!S.currentEntryData) return;
  const entryId = S.currentEntryData.entry.id;
  const fields = { ...(impact?.params || {}) };
  fields.kind = impact?.kind || "nei";
  fields.source ||= entryId;
  fields.dah_factor = String(impact?.contributor_share ?? 1);
  fields.note = impact?.note || impact?.source_comment || "";
  // A shared impact edits its whole group: values plus every share.
  // A shared impact's split has its own editor above this form; the form keeps it.
  const shareMarkup = impact?.shared
    ? `<input type="hidden" name="shares" value="${escapeHtml(JSON.stringify(impact.shared.members.map((member) => ({ contributor: member.id, factor: member.factor }))))}">`
    : `<input type="hidden" name="dah_factor" value="${escapeHtml(fields.dah_factor)}">`;
  const body = `
    ${impact ? "" : `<p class="form-note editor-intro">Per DAH_standards — pick the kind, fill in its own parameters, and the score vector is computed from the spec's formula rather than picked by hand.</p>`}
    ${impact?.shared ? `<p class="form-note editor-intro">Shared impact — these values apply to every entry in the split; the split itself is edited above.</p>` : ""}
    <div class="impact-form">
      <input type="hidden" name="source" value="${escapeHtml(fields.source)}">
      ${impactKindField(fields.kind)}
      <div id="impact-kind-fields" class="form-grid">${impactKindFields(fields.kind, fields)}</div>
      ${shareMarkup}
      ${field("note", `<textarea name="note" rows="2">${escapeHtml(fields.note)}</textarea>`)}
    </div>`;
  const refresh = async (message) => {
    await refreshEntry(entryId);
    showToast(message);
  };
  const host = impact ? action.closest(".details-body") || action : action.closest(".section-actions") || action;
  const editor = showEditor(
    host,
    impact ? "Edit impact" : "Add impact",
    body,
    async (payload) => {
      const path = impact ? `/api/v1/entries/${encodeURIComponent(entryId)}/impacts/${encodeURIComponent(impact.id)}` : `/api/v1/entries/${encodeURIComponent(entryId)}/impacts`;
      await sendJson(path, impact ? "PUT" : "POST", payload);
      await refresh(impact ? "Impact saved" : "Impact added");
    },
    impact ? async () => {
      await sendJson(`/api/v1/entries/${encodeURIComponent(entryId)}/impacts/${encodeURIComponent(impact.id)}`, "DELETE");
      await refresh("Impact deleted");
    } : null,
  );
  bindEmotionSplits(editor);
  const kindFields = editor.querySelector("#impact-kind-fields");
  if (kindFields instanceof HTMLElement) bindProgressBasis(kindFields, entryId);
  const kindSelect = editor.querySelector('select[name="kind"]');
  kindSelect?.addEventListener("change", () => {
    const target = editor.querySelector("#impact-kind-fields");
    if (target instanceof HTMLElement && kindSelect instanceof HTMLSelectElement) {
      target.innerHTML = impactKindFields(kindSelect.value, {});
      bindRangeOutputs(target);
      bindEmotionSplits(target);
      bindProgressBasis(target, entryId);
    }
  });
}

/**
 * An entry field you fill by searching titles. The hidden input carries the
 * id; typing an exact raw id still works, since the text is used as is until
 * a result is picked.
 */
// ---------------------------------------------------------------
// Progress: where an entry stands (planned, watching, finished...).
// ---------------------------------------------------------------
