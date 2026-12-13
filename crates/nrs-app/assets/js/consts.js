// @ts-check
import { app } from "./state.js";
import { renderEntry } from "./entry.js";
import { field } from "./forms.js";
import { escapeHtml, sendJson, showToast } from "./util.js";

export const sections = {
  profile: ["Profile", "Baseline craft and progress: what kind of entry this is and how much of it was consumed."],
  responses: ["Responses", "Specific moments and aftereffects. Repeated NEI/AEI kinds are folded into one glanceable group."],
  resonance: ["Personal resonance", "Attachments, memes, gateways, and other effects that escaped the work itself."],
  adjustments: ["Adjustments", "Explicit score corrections kept separate from observed responses."],
  other: ["Other", "Custom or legacy impacts without a standards category."],
};

// Each section lists its labels in a fixed order (container before
// contained, original before derived) so groups don't reshuffle
// depending on which relation happens to come back first.
export const relationSections = {
  structure: ["Structure", "Collections, albums, franchises, and their members.", ["Contains", "Contained by"]],
  authorship: ["Authorship", "Who made it and where their work appears.", ["Credited on", "Contributors"]],
  lineage: ["Lineage", "Sources and the works derived from them.", ["Derived from", "Source for"]],
  influence: ["Influence", "Music carried into another entry, or value displaced by another work.", ["Features music", "Featured in", "Killed by", "Kills"]],
};


// [kind, label, section] -- section mirrors the server's
// `impact_section`, and groups the kind picker the same way the entry
// page groups impacts.
export const impactKinds = [
  ["cry", "Cry", "responses"],
  ["nei", "Noticeable emotional impact (NEI)", "responses"],
  ["aei", "Appreciable emotional impact (AEI)", "responses"],
  ["ehi", "Exceptional humor impact (EHI)", "responses"],
  ["epi", "Exceptional plot impact (EPI)", "responses"],
  ["jumpscare", "Jumpscare", "responses"],
  ["sleepless_night", "Sleepless night", "responses"],
  ["politics", "Politics", "resonance"],
  ["interest_field", "New interest field (gateway)", "resonance"],
  ["additional", "Additional (buff/nerf)", "adjustments"],
  ["music", "Music", "profile"],
  ["visual", "Visual", "profile"],
  ["writing", "Writing quality", "profile"],
  ["osu_song", "osu! song", "resonance"],
  ["waifu", "Waifu", "resonance"],
  ["meme", "Meme", "resonance"],
  ["pads", "PADS", "responses"],
  ["consumed", "Consumed (boredom)", "profile"],
  ["anime_consumed", "Anime consumed (boredom, by episode)", "profile"],
  ["dropped", "Dropped", "profile"],
  ["music_consumed_progress", "Music consumed progress", "profile"],
];

// DAH_standards visual types: [visual_kind factor, label].
export const visualKinds = [
  ["1.0", "Anime / RPG 3D game"],
  ["0.8", "Animated short / MV / VN / manga"],
  ["0.7", "Anime PV / animated gacha art"],
  ["0.6", "Gacha card art, static"],
  ["0.5", "Light novel visual / semi-animated MV"],
  ["0.3", "Static music video"],
  ["0.25", "Album art / anime promo art"],
];

export const relationKinds = [
  ["contains", "Contains"],
  ["feature_music", "Feature music"],
  ["killed_by", "Killed-by"],
  ["credit", "Credit (contributor → work)"],
];

export const roleNames = ["compose", "arrange", "lyrics", "vocal", "inst_perform", "image", "image_feat", "mv", "albumart", "prod", "inst", "perform", "inst_writing", "inst_total", "vocal_lyrics", "music_total", "image_total", "total"];

export const anchors = [
  "comedy", "hype", "tragedy", "wistful", "cozy", "heartwarming", "hate",
  "discomfort", "waifu", "meme", "hooked", "worldview", "gateway", "writing",
  "visual", "music", "boredom", "additional",
];

// The server's `entry_kind` slugs, in chip order, with display labels.
export const entryKinds = {
  anime: "anime",
  album: "album",
  track: "track",
  artist: "artist",
  franchise: "franchise",
  game: "game",
  vn: "visual novel",
  literature: "literature",
  other: "other",
};

// A type store's own `kind` (`resolve`'s) as an entry kind, like the
// server's `kind_from_store`.
export const storeKinds = {
  anime: "anime",
  anime_movie: "anime",
  manga: "literature",
  novel: "literature",
  light_novel: "literature",
  one_shot: "literature",
  visual_novel: "vn",
  release: "album",
  release_group: "album",
  track: "track",
  artist: "artist",
};

export function storeKindTag(kind) {
  return storeKinds[kind] ? kindTag(storeKinds[kind]) : `<span class="kind-tag">${escapeHtml(kind)}</span>`;
}

export function kindTag(kind) {
  return `<span class="kind-tag" data-kind="${escapeHtml(kind)}">${escapeHtml(entryKinds[kind] || kind)}</span>`;
}

// The entry page's kind tag, as a picker: "auto" keeps the inferred kind.
export function kindSelect(data) {
  const current = data.kind_stored ? data.entry.kind : "";
  const option = (value, label) => `<option value="${escapeHtml(value)}" ${value === current ? "selected" : ""}>${escapeHtml(label)}</option>`;
  return `<select class="kind-tag kind-select" data-kind="${escapeHtml(data.entry.kind)}" aria-label="entry type" title="entry type">
    ${option("", `auto: ${entryKinds[data.inferred_kind] || data.inferred_kind}`)}
    ${Object.entries(entryKinds).map(([kind, label]) => option(kind, label)).join("")}
  </select>`;
}

export function bindKindSelect(data) {
  const select = app.querySelector(".kind-select");
  if (!(select instanceof HTMLSelectElement)) return;
  select.addEventListener("change", async () => {
    select.disabled = true;
    try {
      await sendJson(`/api/v1/entries/${encodeURIComponent(data.entry.id)}/kind`, "PUT", { kind: select.value || null });
      await renderEntry(data.entry.id, { quiet: true });
    } catch (reason) {
      showToast(reason?.message || String(reason), "error");
      select.disabled = false;
    }
  });
}
