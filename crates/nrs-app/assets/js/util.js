// @ts-check
import { app, S } from "./state.js";

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function pathForEntry(id) {
  return `/entries/${encodeURIComponent(id)}`;
}

export async function getJson(path) {
  const version = S.routeVersion;
  S.requestController.abort();
  S.requestController = new AbortController();
  const response = await fetch(path, {
    signal: S.requestController.signal,
    headers: { Accept: "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  if (version !== S.routeVersion) throw new DOMException("Navigation changed", "AbortError");
  if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`);
  return body;
}

export async function sendJson(path, method, body) {
  const response = await fetch(path, {
    method,
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `${response.status} ${response.statusText}`);
  return payload;
}

export function showToast(message, tone = "ok") {
  const toast = document.querySelector("#toast");
  if (!(toast instanceof HTMLElement)) return;
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.classList.add("visible");
  setTimeout(() => toast.classList.remove("visible"), 2200);
}


export function renderError(error) {
  if (error?.name === "AbortError") return;
  app.innerHTML = `<p class="error">${escapeHtml(error?.message || error)}</p>`;
}
