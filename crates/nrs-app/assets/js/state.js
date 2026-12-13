// @ts-check
// Mutable page state shared across modules. Imported bindings are
// read-only, so everything that changes lives on one object.
export const app = /** @type {HTMLElement} */ (document.querySelector("#app"));
if (!app) throw new Error("missing #app");
export const S = {
  requestController: new AbortController(),
  currentEntryData: null,
  searchTimer: undefined,
  routeVersion: 0,
  // Releases whatever the page set up (observers); reset on navigation.
  pageTeardown: null,
  // Keyboard shortcuts of the current page.
  pageKeys: null,
};
