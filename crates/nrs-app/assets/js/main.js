// @ts-check
import { S } from "./state.js";
import { navigate, route } from "./router.js";
import "./entry-actions.js";
import { initChrome } from "./chrome.js";

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest("[data-action]")) return;
  const anchor = event.target.closest("a[data-link]");
  if (!(anchor instanceof HTMLAnchorElement)) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (anchor.origin !== location.origin) return;
  event.preventDefault();
  navigate(anchor.href);
});

window.addEventListener("popstate", route);

document.addEventListener("keydown", (event) => {
  if (!S.pageKeys || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
  S.pageKeys(event, typing);
});

initChrome();
route();
