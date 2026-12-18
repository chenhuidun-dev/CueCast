/**
 * Commercial desktop shell polish (Linear / Raycast / Screen Studio standard):
 * - Suppresses native Edge/Chromium right-click context menu ("Inspect / Print / Save As")
 *   everywhere EXCEPT editable text inputs & textareas (where copy/paste remains intact).
 * - Blocks accidental browser shortcuts (Ctrl+P print, Ctrl+S save page, Ctrl+U view source,
 *   Ctrl+F browser find bar, F5 / Ctrl+R accidental reload that could interrupt recording).
 * - Prevents accidental ghost image dragging.
 */
let installed = false;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type.toLowerCase();
    return type !== "range" && type !== "checkbox" && type !== "radio" && type !== "button";
  }
  return Boolean(target.closest("[data-allow-context-menu]"));
}

export function installDesktopPolish() {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("contextmenu", (e) => {
    if (!isEditableElement(e.target)) {
      e.preventDefault();
    }
  });

  window.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    const ctrlOrMeta = e.ctrlKey || e.metaKey;

    if (e.key === "F5" || (ctrlOrMeta && (key === "r" || key === "p" || key === "s" || key === "u" || key === "f"))) {
      const isDevServer =
        window.location.hostname === "localhost" && window.location.port === "1420";
      if (!isDevServer) {
        e.preventDefault();
      } else if (key === "p" || key === "s" || key === "u") {
        e.preventDefault();
      }
    }
  });

  window.addEventListener("dragstart", (e) => {
    if (e.target instanceof HTMLImageElement) {
      e.preventDefault();
    }
  });
}
