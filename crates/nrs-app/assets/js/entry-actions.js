// @ts-check
// Delegated handlers for the entry page's [data-action] buttons.
import { S, app } from "./state.js";
import { confirmImpact, shareImpact, deleteRelation, closeEditor, openRawImpactEditor } from "./editors.js";
import { openImpactEditor } from "./profile.js";
import { openDerivationEditor, openRelationEditor, openRenameEditor, refreshTitle, openMergeEditor } from "./relation-editors.js";

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const action = event.target.closest("[data-action]");
  if (!(action instanceof HTMLElement)) return;
  const name = action.dataset.action;
  const data = S.currentEntryData;
  if (name === "add-impact") openImpactEditor(null, action);
  if (name === "edit-impact") {
    const impact = data?.impacts.find((item) => item.id === action.dataset.id);
    if (impact) {
      if (impact.kind) openImpactEditor(impact, action);
      else if (!impact.shared) openRawImpactEditor(impact, action);
    }
  }
  if (name === "confirm-impact") confirmImpact(action.dataset.id);
  if (name === "share-impact") shareImpact(action.dataset.id);
  if (name === "add-relation") openRelationEditor(null, action);
  if (name === "edit-sources") openDerivationEditor(data?.entry.id, action);
  if (name === "edit-relation") {
    const relation = data?.relations.find((item) => item.id === action.dataset.id);
    if (relation?.kind === "derived_from") openDerivationEditor(relation.to, action);
    else if (relation) openRelationEditor(relation, action);
  }
  if (name === "delete-relation") deleteRelation(action.dataset.id);
  if (name === "rename-entry") openRenameEditor(action);
  if (name === "refresh-title") refreshTitle(action);
  if (name === "merge-entry") openMergeEditor(action);
  if (name === "close-editor") closeEditor(action);
});

// Opening an impact's details opens its editor.
app.addEventListener("toggle", (event) => {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.classList.contains("card-details") || !details.open || !details.isConnected || details.querySelector(".inline-editor-panel")) return;
  const button = details.querySelector('[data-action="edit-impact"]');
  if (button instanceof HTMLButtonElement) button.click();
}, true);
