// @ts-check
// Shell behaviour outside the routed page: theme switch, drawer.
const KEY = "nrs.theme";

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(KEY, theme); } catch {}
  const toggle = document.querySelector("#theme-toggle");
  const label = document.querySelector("#theme-label");
  const light = theme === "nrs-sleeve";
  if (toggle instanceof HTMLInputElement) toggle.checked = light;
  if (label) label.textContent = light ? "Sleeve (light)" : "Night (dark)";
}

export function initChrome() {
  applyTheme(document.documentElement.dataset.theme || "nrs-night");
  document.querySelector("#theme-toggle")?.addEventListener("change", (event) => {
    applyTheme(event.target instanceof HTMLInputElement && event.target.checked ? "nrs-sleeve" : "nrs-night");
  });
  // Close the mobile drawer after a navigation.
  document.querySelector(".drawer-side")?.addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest("a[data-link]")) return;
    const box = document.querySelector("#nav-drawer");
    if (box instanceof HTMLInputElement) box.checked = false;
  });
}
