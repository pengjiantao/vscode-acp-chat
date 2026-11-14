import type { WebviewContext } from "../context";
import type { NoticeMessage } from "../types";

/** Payload extracted from an ACP `notice` session update. */
type NoticePayload = Pick<NoticeMessage, "severity" | "title" | "description">;

interface NoticeStyle {
  className: string;
  icon: string;
}

const INFO_STYLE: NoticeStyle = {
  className: "notice-info",
  icon: "codicon-info",
};

/**
 * Severity → presentation mapping. Unknown/custom severities fall back to
 * `info` (the protocol allows implementation-specific values). A `Map` is
 * used so an arbitrary string key can never hit `Object.prototype`.
 */
const SEVERITY_STYLES = new Map<string, NoticeStyle>([
  ["info", INFO_STYLE],
  ["warning", { className: "notice-warning", icon: "codicon-warning" }],
  ["error", { className: "notice-error", icon: "codicon-error" }],
]);

/**
 * One inline, dismissible block for an ACP `notice` session update.
 *
 * Notices are live hints rather than session history, so the block owns no
 * stream lifecycle: it is appended once, stays until the user dismisses it,
 * and disappears with the session container on clear/reload. All agent
 * supplied strings are assigned with `textContent` — the protocol defines
 * them as plain text.
 *
 * The live region lives on `.notice-body`, not on the outer block: the
 * dismiss button stays outside it so assistive tech is not asked to announce
 * an interactive control. `setContent` must be called after the element has
 * been inserted, so screen readers observe an empty region gaining text.
 */
export class NoticeBlock {
  readonly element: HTMLElement;
  private readonly iconGlyphEl: HTMLElement;
  private readonly bodyEl: HTMLElement;

  constructor(
    private readonly ctx: WebviewContext,
    onDismiss?: () => void
  ) {
    const { doc } = ctx;
    this.element = doc.createElement("div");
    this.element.className = "block block-notice notice-info";

    const icon = doc.createElement("span");
    icon.className = "notice-icon";
    // Codicons are private-use glyphs; keep them out of the accessibility tree.
    icon.setAttribute("aria-hidden", "true");
    this.iconGlyphEl = doc.createElement("span");
    this.iconGlyphEl.className = "codicon codicon-info";
    icon.appendChild(this.iconGlyphEl);
    this.element.appendChild(icon);

    this.bodyEl = doc.createElement("div");
    this.bodyEl.className = "notice-body";
    this.bodyEl.setAttribute("role", "status");
    this.bodyEl.setAttribute("aria-live", "polite");
    this.element.appendChild(this.bodyEl);

    const dismiss = doc.createElement("button");
    dismiss.type = "button";
    dismiss.className = "notice-dismiss";
    dismiss.setAttribute("aria-label", "Dismiss notification");
    dismiss.title = "Dismiss";
    const closeIcon = doc.createElement("span");
    closeIcon.className = "codicon codicon-close";
    dismiss.appendChild(closeIcon);
    dismiss.addEventListener("click", () => {
      this.element.remove();
      onDismiss?.();
    });
    this.element.appendChild(dismiss);
  }

  /**
   * Fill the live region. Called right after insertion so the region exists
   * before its content changes; the protocol marks both fields as plain text,
   * so they are never parsed as HTML/Markdown.
   */
  setContent(notice: NoticePayload): void {
    const style = SEVERITY_STYLES.get(notice.severity) ?? INFO_STYLE;
    this.element.classList.remove(
      "notice-info",
      "notice-warning",
      "notice-error"
    );
    this.element.classList.add(style.className);
    this.iconGlyphEl.className = `codicon ${style.icon}`;

    const { doc } = this.ctx;
    this.bodyEl.textContent = "";

    const titleEl = doc.createElement("div");
    titleEl.className = "notice-title";
    titleEl.textContent = (notice.title ?? "").trim() || "Notice";
    this.bodyEl.appendChild(titleEl);

    const description = (notice.description ?? "").trim();
    if (description) {
      const descriptionEl = doc.createElement("div");
      descriptionEl.className = "notice-description";
      descriptionEl.textContent = description;
      this.bodyEl.appendChild(descriptionEl);
    }
  }
}
