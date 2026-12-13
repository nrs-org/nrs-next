// @ts-check
import { app, S } from "./state.js";
import { kindTag, relationSections, sections, storeKindTag } from "./consts.js";
import { refreshEntry } from "./editors.js";
import { escapeHtml, pathForEntry, sendJson, showToast } from "./util.js";

// Past this many anchor weights/routes an inline list is noise, so it
// moves behind a disclosure instead.
export const TRANSFORM_INLINE_LIMIT = 4;

export function transformParts(transform) {
  if (transform.type === "regional") return ["anchor weights", transform.weights.map(({ anchor, weight }) => `${anchor} ${Math.round(weight * 100)}%`)];
  if (transform.type === "scalar_with_overrides") return ["anchor weights", [
    `default ${formatPercent(transform.factor)}`,
    ...transform.weights.map(({ anchor, weight }) => `${anchor} ${formatPercent(weight)}`),
  ]];
  if (transform.type === "transport") return ["anchor routes", transform.routes.map(({ from, to, weight }) => `${from}→${to} ${Math.round(weight * 100)}%`)];
  return [transform.type, []];
}

export function formatPercent(fraction) {
  return new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 }).format(fraction);
}

export function transformList(parts) {
  return `<div class="transform-list">${parts.map((part) => `<div>${escapeHtml(part)}</div>`).join("")}</div>`;
}

export function transformMarkup(transform) {
  if (!transform) return "";
  if (transform.type === "scalar") {
    return transform.factor === 1 ? "full weight" : `${formatPercent(transform.factor)} weight`;
  }
  const [label, parts] = transformParts(transform);
  if (parts.length <= TRANSFORM_INLINE_LIMIT) return escapeHtml(parts.join(" · "));
  return `<details class="inline-disclosure"><summary>${escapeHtml(label)} · ${parts.length}</summary>${transformList(parts)}</details>`;
}

// A credit is shown as the roles expression someone actually wrote
// (`compose*0.6+arrange*0.4`), with the computed weights one click
// away for checking the math.
export function relationWeightMarkup(relation) {
  if (relation.kind === "derived_from" && relation.params.transformation) {
    const share = relation.params.share;
    return `<span>${escapeHtml(relation.params.transformation)}${share == null ? "" : ` · ${formatPercent(share)} source share`}</span><span>${transformMarkup(relation.transform)}</span>`;
  }
  if (relation.kind === "credit" && relation.params.roles) {
    const [, parts] = transformParts(relation.transform);
    const matrix = parts.length ? transformList(parts) : `<div class="transform-list">${transformMarkup(relation.transform)}</div>`;
    return `<span>${escapeHtml(relation.params.roles)}</span><details class="inline-disclosure"><summary>matrix</summary>${matrix}</details>`;
  }
  return transformMarkup(relation.transform);
}

/** `position` (from `bindTracklist`) numbers the row as an album track. */
export function relationRow(relation, position = null) {
  return `<div class="relation-row${position == null ? "" : " track-row"}">
    ${position == null ? "" : `<span class="track-no">${escapeHtml(position)}</span>`}
    <a class="relation-title" href="${pathForEntry(relation.other.id)}" data-link>${escapeHtml(relation.other.title)}</a>
    <span class="relation-kind">${kindTag(relation.other.kind)}</span>
    <div class="relation-weight">${relationWeightMarkup(relation)}</div>
    <div class="relation-actions">${relation.editable ? `<button class="edit-link" type="button" data-action="edit-relation" data-id="${escapeHtml(relation.id)}">edit</button>` : ""}<button class="edit-link danger-button" type="button" data-action="delete-relation" data-id="${escapeHtml(relation.id)}">delete</button></div>
  </div>`;
}

/** A store track no `contains` from this entry binds: one dim line. */
export function unlinkedTrackRow(position, title) {
  return `<div class="relation-row track-row unlinked">
    <span class="track-no">${escapeHtml(position)}</span>
    <span class="relation-title">${escapeHtml(title || "untitled track")}</span>
    <span class="relation-kind">not linked</span>
  </div>`;
}

/**
 * An album's Contains group in the music store's track order: linked
 * tracks numbered, the store's other tracks as dim lines in between,
 * relations the tracklist doesn't have last. The plain list stays when
 * the store has no tracklist for the entry or can't be reached.
 */
export async function bindTracklist(data) {
  const group = app.querySelector('details.relation-group[data-disclosure="relations-Contains"]');
  if (data.entry.store !== "url" || !(group instanceof HTMLDetailsElement)) return;
  let tracks;
  try {
    const response = await fetch(`/api/v1/entries/${encodeURIComponent(data.entry.id)}/tracklist`);
    if (!response.ok) return;
    ({ tracks } = await response.json());
  } catch {
    return;
  }
  if (!tracks?.length || S.currentEntryData !== data || !group.isConnected) return;

  const pending = new Map(data.relations.filter((relation) => relation.label === "Contains").map((relation) => [relation.id, relation]));
  const discs = new Set(tracks.map((track) => track.disc ?? 1));
  const position = (track) =>
    track.track == null ? "·" : discs.size > 1 ? `${track.disc ?? 1}-${String(track.track).padStart(2, "0")}` : String(track.track);
  const rows = [];
  let linkedTracks = 0;
  for (const track of tracks) {
    const linked = track.relation_ids.map((id) => pending.get(id)).filter(Boolean);
    if (linked.length) linkedTracks++;
    for (const relation of linked) {
      pending.delete(relation.id);
      rows.push(relationRow(relation, position(track)));
    }
    if (!linked.length) rows.push(unlinkedTrackRow(position(track), track.title));
  }
  for (const relation of pending.values()) rows.push(relationRow(relation, "·"));

  const count = group.querySelector(":scope > summary .count");
  if (count) {
    count.textContent = `${linkedTracks}/${tracks.length} tracks`;
    count.setAttribute("title", "tracks linked by contains / tracks on the store's tracklist");
  }
  group.querySelectorAll(":scope > .relation-row").forEach((row) => row.remove());
  group.insertAdjacentHTML("beforeend", rows.join(""));
  group.classList.add("tracklist");
}

/**
 * What the entry's store suggests around it that NRS doesn't record yet
 * (a track's album, an album's tracks), as a checklist: picked rows add
 * the other entry when NRS lacks it, then the relation. The albums a
 * track is on start checked; an album's tracks don't.
 */
export async function bindRelated(data) {
  const slot = app.querySelector(".related-slot");
  if (data.entry.store !== "url" || !(slot instanceof HTMLElement)) return;
  let suggestions;
  try {
    const response = await fetch(`/api/v1/entries/${encodeURIComponent(data.entry.id)}/related`);
    if (!response.ok) return;
    ({ suggestions } = await response.json());
  } catch {
    return;
  }
  if (S.currentEntryData !== data || !slot.isConnected) return;
  const open = suggestions.filter((suggestion) => !suggestion.relation_exists);
  if (!open.length) return;
  slot.innerHTML = `
    <details class="relation-group related-group" open>
      <summary>Suggested by the ${escapeHtml(open[0].store)} store <span class="count">${open.length}</span></summary>
      <form class="related-form">
        ${open.map(relatedRow).join("")}
        <div class="related-actions">
          ${open.length > 3 ? `<button class="link-button" type="button" data-related-all>select all</button>` : ""}
          <button class="button primary" type="submit">add selected</button>
        </div>
      </form>
    </details>`;
  const form = slot.querySelector(".related-form");
  if (!(form instanceof HTMLFormElement)) return;
  const boxes = () => [...form.querySelectorAll('input[name="pick"]')];
  form.addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest("[data-related-all]")) return;
    const all = boxes().every((box) => box.checked);
    boxes().forEach((box) => (box.checked = !all));
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const items = boxes()
      .filter((box) => box.checked)
      .map((box) => {
        const suggestion = open[Number(box.value)];
        const edition = form.querySelector(`select[name="edition-${box.value}"]`);
        const storeId = edition instanceof HTMLSelectElement ? edition.value : suggestion.target.store_id;
        return { store_id: storeId, kind: suggestion.kind, direction: suggestion.direction };
      });
    if (!items.length) return;
    const button = form.querySelector('button[type="submit"]');
    if (button instanceof HTMLButtonElement) button.disabled = true;
    try {
      const result = await sendJson(`/api/v1/entries/${encodeURIComponent(data.entry.id)}/related`, "POST", { items });
      const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
      showToast(`Added ${plural(result.relations_added, "relation", "relations")}, ${plural(result.entries_added, "new entry", "new entries")}`);
      await refreshEntry(data.entry.id);
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      if (button instanceof HTMLButtonElement) button.disabled = false;
    }
  });
}

/** An edition in a picker: its title, where it's from, and its date. */
export function editionLabel(edition) {
  let host = "";
  try {
    host = new URL(edition.canonical_url).hostname.replace(/^www\./, "");
  } catch {}
  const parts = [edition.title, host, edition.release_date?.slice(0, 10), `${edition.urls?.length || 0} links`];
  return parts.filter(Boolean).join(" · ");
}

// How the target relates to this entry, as the relation sections word it.
export function relatedPhrase(suggestion) {
  const incoming = suggestion.direction === "incoming";
  if (suggestion.kind === "contains") return incoming ? "on" : "contains";
  if (suggestion.kind === "remix" || suggestion.kind === "derived_from") return incoming ? "derived from" : "source for";
  return incoming ? `${suggestion.kind} of` : suggestion.kind;
}

export function relatedRow(suggestion, index) {
  const target = suggestion.target;
  const title = suggestion.target_entry_id
    ? `<a class="relation-title" href="${pathForEntry(suggestion.target_entry_id)}" data-link>${escapeHtml(target.title)}</a>`
    : `<span class="relation-title">${escapeHtml(target.title)}</span>`;
  const details = [suggestion.evidence, target.subtitle, target.release_date?.slice(0, 10)].filter(Boolean);
  const editions = suggestion.editions || [];
  // Several editions of one work: NRS's one is already chosen, else pick.
  let editionPicker = "";
  if (editions.length > 1 && suggestion.target_entry_id) {
    editionPicker = `<span class="related-editions">${editions.length} editions</span>`;
  } else if (editions.length > 1) {
    editionPicker = `<select class="related-editions" name="edition-${index}" aria-label="edition to add">
      ${editions.map(({ target: edition }) => `<option value="${escapeHtml(edition.store_id)}">${escapeHtml(editionLabel(edition))}</option>`).join("")}
    </select>`;
  }
  return `<label class="relation-row related-row">
    <input type="checkbox" name="pick" value="${index}" ${suggestion.direction === "incoming" ? "checked" : ""}>
    <span class="related-what"><span class="related-phrase">${escapeHtml(relatedPhrase(suggestion))}</span>${title}</span>
    <span class="relation-kind">${storeKindTag(target.kind)} ${suggestion.target_entry_id ? "in NRS" : "new entry"}</span>
    <span class="related-details">${escapeHtml(details.join(" · "))}${editionPicker}</span>
  </label>`;
}


export function relationSectionsMarkup(relations) {
  return Object.entries(relationSections)
    .map(([section, [title, description, order]]) => {
      const sectionRelations = relations.filter((relation) => relation.section === section);
      if (!sectionRelations.length) return "";
      const labels = [...new Set(sectionRelations.map((relation) => relation.label))]
        .sort((a, b) => order.indexOf(a) - order.indexOf(b));
      return `
        <section class="subsection relation-section" data-section="${section}">
          <h3 class="subsection-title">${title}</h3>
          <p class="section-intro">${description}</p>
          <div class="relation-groups">
            ${labels.map((label) => {
              const rows = sectionRelations.filter((relation) => relation.label === label);
              return `<details class="relation-group" ${rows.length <= 6 ? "open" : ""} data-disclosure="relations-${escapeHtml(label)}">
                <summary>${escapeHtml(label)}<span class="count">${rows.length}</span></summary>
                ${rows.map((relation) => relationRow(relation)).join("")}
              </details>`;
            }).join("")}
          </div>
        </section>`;
    })
    .join("");
}
