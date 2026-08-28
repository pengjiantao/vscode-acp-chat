/**
 * Small DOM lookup helper for webview widgets/components.
 *
 * Centralizing this keeps component constructors focused on their ownership
 * boundary instead of repeating non-null assertions for every id lookup.
 */
export function getRequiredElement<T extends HTMLElement = HTMLElement>(
  doc: Document,
  id: string
): T {
  const element = doc.getElementById(id);
  if (!element) {
    throw new Error(`Missing required webview element: #${id}`);
  }
  return element as T;
}

/**
 * Checks whether an event target is an editable element (e.g. input, textarea,
 * or contenteditable container).
 */
export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const candidate = target as {
    nodeType?: number;
    parentElement?: HTMLElement | null;
    isContentEditable?: boolean;
    tagName?: string;
    closest?: (selector: string) => Element | null;
  };

  if (typeof candidate.nodeType !== "number") {
    return false;
  }

  const element: HTMLElement | null =
    candidate.nodeType === 1
      ? (candidate as HTMLElement)
      : (candidate.parentElement ?? null);

  if (!element) {
    return false;
  }

  if (element.isContentEditable) {
    return true;
  }

  const tagName =
    typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true;
  }

  if (typeof element.closest === "function") {
    if (
      element.closest(
        "input, textarea, select, [contenteditable]:not([contenteditable='false'])"
      )
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Checks whether a mouse event occurred over an active text selection.
 */
export function isClickOnSelection(e: MouseEvent, win: Window): boolean {
  const selection = win.getSelection ? win.getSelection() : null;
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }

  const selectedText = selection.toString ? selection.toString() : "";
  if (!selectedText || selectedText.trim().length === 0) {
    return false;
  }

  let hasValidRects = false;
  const clientX = typeof e.clientX === "number" ? e.clientX : 0;
  const clientY = typeof e.clientY === "number" ? e.clientY : 0;

  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (!range || typeof range.getClientRects !== "function") {
      continue;
    }
    const rects = range.getClientRects();

    if (rects && rects.length > 0) {
      hasValidRects = true;
      for (let j = 0; j < rects.length; j++) {
        const r = rects[j];
        if (r.width === 0 && r.height === 0) {
          continue;
        }
        if (
          clientX >= r.left - 1 &&
          clientX <= r.right + 1 &&
          clientY >= r.top - 1 &&
          clientY <= r.bottom + 1
        ) {
          return true;
        }
      }
    }
  }

  if (hasValidRects) {
    return false;
  }

  if (
    e.target &&
    typeof (e.target as Node).nodeType === "number" &&
    typeof selection.containsNode === "function"
  ) {
    try {
      return selection.containsNode(e.target as Node, true);
    } catch {
      return false;
    }
  }

  return false;
}
