// @ts-check
import { anchors, impactKinds, sections, visualKinds } from "./consts.js";
import { splitColors } from "./split.js";
import { escapeHtml } from "./util.js";

export function fieldValue(fields, name, fallback = "") {
  return fields?.[name] ?? fallback;
}

export function field(label, control, hint = "") {
  return `<label class="form-field"><span>${escapeHtml(label)}</span>${control}${hint ? `<small>${escapeHtml(hint)}</small>` : ""}</label>`;
}

export function textField(fields, name, label, fallback = "", type = "text", extra = "") {
  return field(label, `<input name="${name}" type="${type}" value="${escapeHtml(fieldValue(fields, name, fallback))}" ${extra}>`);
}

export function rangeField(fields, name, label, fallback = "0.5", min = "0", max = "1", step = "0.05") {
  const value = fieldValue(fields, name, fallback);
  return field(label, `<div class="range-control"><input name="${name}" type="range" min="${min}" max="${max}" step="${step}" value="${escapeHtml(value)}"><output>${escapeHtml(value)}</output><div class="range-bounds"><span>${min}</span><span>${max}</span></div></div>`);
}

export function selectField(fields, name, label, choices, fallback = choices[0]?.[0] || "") {
  const value = fieldValue(fields, name, fallback);
  return field(label, `<select name="${name}">${choices.map(([key, text]) => `<option value="${escapeHtml(key)}" ${String(key) === String(value) ? "selected" : ""}>${escapeHtml(text)}</option>`).join("")}</select>`);
}

export function impactKindField(value) {
  const groups = Object.entries(sections)
    .filter(([section]) => section !== "other")
    .map(([section, [title]]) => `<optgroup label="${escapeHtml(title)}">${impactKinds
      .filter(([, , kindSection]) => kindSection === section)
      .map(([key, text]) => `<option value="${escapeHtml(key)}" ${key === value ? "selected" : ""}>${escapeHtml(text)}</option>`)
      .join("")}</optgroup>`)
    .join("");
  return field("kind", `<select name="kind">${groups}</select>`);
}

export function formatDurationInput(value) {
  if (value == null || value === "") return "";
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return String(value ?? "");
  const seconds = Math.round(minutes * 60);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export function durationField(fields, name, label, fallback) {
  const value = formatDurationInput(fieldValue(fields, name, fallback));
  return field(label, `<input name="${name}" type="text" value="${escapeHtml(value)}" placeholder="3:41">`, "M:SS, H:MM:SS, or numeric minutes");
}

/**
 * Emotion blend as a split: each anchor is a segment of one bar summing to
 * 1 (every stored blend does). Dragging a boundary trades weight between
 * the two neighbours; the form still submits anchor1..4 / weight1..4.
 */
export function blendFields(fields) {
  const slots = [1, 2, 3, 4]
    .map((number) => ({ anchor: fieldValue(fields, `anchor${number}`), weight: Number(fieldValue(fields, `weight${number}`, "0")) || 0 }))
    .filter((slot) => slot.anchor);
  const hidden = [1, 2, 3, 4].map((number) => `<input type="hidden" name="anchor${number}" value=""><input type="hidden" name="weight${number}" value="">`).join("");
  return `<div class="form-field full emotion-split" data-emotion-split="${escapeHtml(JSON.stringify(slots))}">
    <span>emotions</span>
    <div class="emo-body">
      <div class="split-bar editable" data-bar></div>
      <div class="emo-rows"><span data-rows class="emo-chips"></span><select data-add-anchor aria-label="add anchor"><option value="">+ anchor</option>${anchors.map((anchor) => `<option value="${anchor}">${anchor}</option>`).join("")}</select><button class="link-button" type="button" data-even>split evenly</button><span class="dim" data-total></span></div>
    </div>
    ${hidden}
  </div>`;
}

export function bindEmotionSplits(root) {
  root.querySelectorAll("[data-emotion-split]").forEach((editor) => {
    if (!(editor instanceof HTMLElement) || editor.dataset.bound) return;
    editor.dataset.bound = "true";
    const slots = JSON.parse(editor.dataset.emotionSplit || "[]");
    const bar = editor.querySelector("[data-bar]");
    const rows = editor.querySelector("[data-rows]");
    const add = editor.querySelector("[data-add-anchor]");
    const round = (value) => Math.round(value * 100) / 100;
    const total = () => slots.reduce((sum, slot) => sum + slot.weight, 0);
    const paint = () => {
      let left = 0;
      slots.forEach((slot, index) => {
        const seg = editor.querySelector(`[data-seg="${index}"]`);
        if (seg instanceof HTMLElement) {
          seg.style.left = `${left * 100}%`;
          seg.style.width = `${slot.weight * 100}%`;
          seg.textContent = slot.weight >= .12 ? slot.anchor : "";
        }
        left += slot.weight;
        const handle = editor.querySelector(`[data-handle="${index}"]`);
        if (handle instanceof HTMLElement) handle.style.left = `${left * 100}%`;
        const input = editor.querySelector(`[data-weight="${index}"]`);
        if (input instanceof HTMLInputElement && document.activeElement !== input) input.value = slot.weight.toFixed(2);
      });
      [1, 2, 3, 4].forEach((number) => {
        const slot = slots[number - 1];
        const anchorInput = editor.querySelector(`input[name="anchor${number}"]`);
        const weightInput = editor.querySelector(`input[name="weight${number}"]`);
        if (anchorInput instanceof HTMLInputElement) anchorInput.value = slot ? slot.anchor : "";
        if (weightInput instanceof HTMLInputElement) weightInput.value = slot ? String(slot.weight) : "";
      });
      const sum = editor.querySelector("[data-total]");
      if (sum) sum.textContent = slots.length && Math.abs(total() - 1) > .005 ? `total ${total().toFixed(2)} (should be 1)` : "";
      if (add instanceof HTMLSelectElement) {
        add.disabled = slots.length >= 4;
        [...add.options].forEach((option) => option.disabled = !!option.value && slots.some((slot) => slot.anchor === option.value));
      }
    };
    // Takes `amount` from (or gives it to) every slot but `keep`, in
    // proportion to their weights, so the total stays put.
    const rebalance = (keep, amount) => {
      const others = slots.filter((_, index) => index !== keep);
      const pool = others.reduce((sum, slot) => sum + slot.weight, 0);
      others.forEach((slot) => {
        slot.weight = round(pool > 0 ? slot.weight - amount * (slot.weight / pool) : Math.max(0, -amount / others.length));
      });
    };
    const render = () => {
      if (bar instanceof HTMLElement) {
        bar.innerHTML = slots.map((slot, index) => `<span class="split-seg" data-seg="${index}" style="background:${splitColors[index % splitColors.length]}"></span>`).join("")
          + slots.slice(0, -1).map((_, index) => `<span class="split-handle" data-handle="${index}" role="slider" tabindex="0" aria-label="boundary ${index + 1}"></span>`).join("");
      }
      if (rows instanceof HTMLElement) {
        rows.innerHTML = slots.map((slot, index) => `<span class="emo-chip"><span class="split-swatch" style="background:${splitColors[index % splitColors.length]}"></span>${escapeHtml(slot.anchor)}<input type="number" min="0" max="1" step="0.05" data-weight="${index}" aria-label="${escapeHtml(slot.anchor)} weight"><button type="button" class="chip-x" data-remove="${index}" aria-label="remove ${escapeHtml(slot.anchor)}">×</button></span>`).join("")
          || `<span class="dim">no anchors yet</span>`;
      }
      rows?.querySelectorAll("[data-weight]").forEach((input) => input.addEventListener("input", () => {
        const index = Number(input.dataset.weight);
        const value = Number(input.value);
        if (!Number.isFinite(value) || slots.length < 2) return;
        const next = Math.min(1, Math.max(0, value));
        rebalance(index, next - slots[index].weight);
        slots[index].weight = round(next);
        paint();
      }));
      rows?.querySelectorAll("[data-remove]").forEach((button) => button.addEventListener("click", () => {
        const index = Number(button.dataset.remove);
        const freed = slots[index].weight;
        slots.splice(index, 1);
        const pool = total();
        slots.forEach((slot) => slot.weight = round(pool > 0 ? slot.weight + freed * (slot.weight / pool) : 1 / slots.length));
        render();
      }));
      bar?.querySelectorAll("[data-handle]").forEach((handle) => {
        if (!(handle instanceof HTMLElement) || !(bar instanceof HTMLElement)) return;
        const index = Number(handle.dataset.handle);
        const move = (at) => {
          const lower = slots.slice(0, index).reduce((sum, slot) => sum + slot.weight, 0);
          const upper = lower + slots[index].weight + slots[index + 1].weight;
          const boundary = Math.min(upper, Math.max(lower, Math.round(at * 100) / 100));
          slots[index + 1].weight = round(upper - boundary);
          slots[index].weight = round(boundary - lower);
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
          const edge = slots.slice(0, index + 1).reduce((sum, slot) => sum + slot.weight, 0);
          move(edge + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? .1 : .01));
        });
      });
      paint();
    };
    add?.addEventListener("change", () => {
      const anchor = add.value;
      add.value = "";
      if (!anchor || slots.length >= 4 || slots.some((slot) => slot.anchor === anchor)) return;
      // A first anchor takes everything; later ones start at 0 to be dragged in.
      slots.push({ anchor, weight: slots.length ? 0 : 1 });
      render();
    });
    editor.querySelector("[data-even]")?.addEventListener("click", () => {
      slots.forEach((slot) => slot.weight = round(1 / slots.length));
      render();
    });
    render();
  });
}

export function periodFields(fields, fallbackDays) {
  const fromExpression = fieldValue(fields, "period_from_expression");
  const toExpression = fieldValue(fields, "period_to_expression");
  return `
    <div class="form-field full"><span>calendar range</span><div class="date-range">
      <input name="period_from" type="date" value="${escapeHtml(fieldValue(fields, "period_from"))}"><span>→</span>
      <input name="period_to" type="date" value="${escapeHtml(fieldValue(fields, "period_to"))}">
    </div><div class="expression-row">
      <label><input name="period_from_expression" type="checkbox" value="${escapeHtml(fromExpression || "today")}" ${fromExpression ? "checked" : ""}> start follows ${escapeHtml(fromExpression || "today")}</label>
      <label><input name="period_to_expression" type="checkbox" value="${escapeHtml(toExpression || "today")}" ${toExpression ? "checked" : ""}> end follows ${escapeHtml(toExpression || "today")}</label>
    </div><small>Optional. Dynamic endpoints are resolved whenever this is saved or reimported.</small></div>
    ${textField(fields, "days", "fallback days", fallbackDays, "number", 'min="0" step="1"')}`;
}

export function impactKindFields(kind, fields) {
  if (["cry", "ehi"].includes(kind)) return blendFields(fields);
  if (["nei", "aei"].includes(kind)) return `${rangeField(fields, "factor", "intensity")}${selectField(fields, "sign", "sign", [["1", "positive"], ["-1", "negative"]], "1")}${blendFields(fields)}`;
  if (kind === "epi") return `${rangeField(fields, "factor", "intensity")}${blendFields(fields)}`;
  if (kind === "pads") return `${periodFields(fields, "3")}${blendFields(fields)}`;
  if (["jumpscare", "sleepless_night", "politics", "dropped"].includes(kind)) return "";
  if (kind === "interest_field") return selectField(fields, "new_field", "new field?", [["true", "yes — genuinely new interest"], ["false", "no — same field as before"]], "false");
  if (kind === "additional") return rangeField(fields, "value", "signed adjustment", "0.5", "-2", "2");
  if (kind === "music") return rangeField(fields, "music_base", "music quality");
  if (kind === "waifu") return periodFields(fields, "90");
  if (kind === "music_consumed_progress") return durationField(fields, "duration_minutes", "duration", "");
  if (kind === "meme") return `${rangeField(fields, "strength", "strength", "1", "0", "2")}${periodFields(fields, "30")}`;
  if (kind === "osu_song") return `${rangeField(fields, "personal", "personal impact")}${rangeField(fields, "community", "community impact", "0.3")}`;
  if (kind === "consumed") return `${rangeField(fields, "boredom", "boredom")}${durationField(fields, "duration_minutes", "duration", "180")}`;
  if (kind === "anime_consumed") return `${rangeField(fields, "boredom", "boredom")}${textField(fields, "episodes", "episodes", "", "number", 'min="0" step="0.01" placeholder="12"')}${durationField(fields, "episode_duration_minutes", "duration per episode", "")}`;
  if (kind === "visual") return `${selectField(fields, "visual_kind", "visual kind", visualKinds.map(([value, label]) => [value, `${label} (${value})`]), "1.0")}${rangeField(fields, "base", "quality")}${rangeField(fields, "unique", "uniqueness")}${textField(fields, "media_url", "MV / artwork link", "", "url", 'placeholder="https://youtu.be/…"')}`;
  if (kind === "writing") return `${rangeField(fields, "character_complexity", "character complexity")}${rangeField(fields, "story_quality", "story quality")}${rangeField(fields, "pacing", "pacing")}${rangeField(fields, "originality", "originality")}`;
  return `<p class="error full">Unknown impact kind.</p>`;
}

// ---------------------------------------------------------------
// Visual panel: the entry's artwork next to a grader for its visual
// impacts, with the kind's other visual grades as a ladder to grade
// against.
// ---------------------------------------------------------------
