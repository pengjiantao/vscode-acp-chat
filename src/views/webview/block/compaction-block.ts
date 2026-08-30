import type { WebviewContext } from "../context";
import {
  hasUnclosedFence,
  highlightCodeBlocks,
  marked,
} from "../marked-config";

/**
 * Compaction block rendered inline in the message list.
 *
 * Each ACP `compaction_update` id gets its own block at the timeline
 * position where the first update arrived; later updates with the same id
 * patch it in place and `compaction_summary_chunk` content is appended.
 * While `in_progress` the block stays expanded with a spinner; terminal
 * statuses collapse it (failed keeps it open to show the error).
 */
export class CompactionBlock {
  readonly element: HTMLElement;
  private detailsEl: HTMLElement;
  private iconEl: HTMLElement;
  private titleEl: HTMLElement;
  private errorEl: HTMLElement;
  private contentEl: HTMLElement;
  private rawContent = "";
  private pendingRenderCancel: (() => void) | null = null;

  constructor(
    private ctx: WebviewContext,
    readonly compactionId: string
  ) {
    const { doc } = ctx;
    this.element = doc.createElement("div");
    this.element.className = "block block-compaction";
    this.element.setAttribute("role", "status");
    this.element.setAttribute("aria-live", "polite");
    this.element.setAttribute("aria-label", "Context compaction");
    this.element.innerHTML = `
      <details class="agent-compaction" open>
        <summary class="compaction-header">
          <span class="compaction-icon"><span class="codicon codicon-loading codicon-modifier-spin"></span></span>
          <span class="compaction-title">Compacting context…</span>
        </summary>
        <div class="compaction-error" hidden></div>
        <div class="compaction-content"></div>
      </details>
    `;
    this.detailsEl = this.element.querySelector("details")!;
    this.iconEl = this.element.querySelector(".compaction-icon")!;
    this.titleEl = this.element.querySelector(".compaction-title")!;
    this.errorEl = this.element.querySelector(".compaction-error")!;
    this.contentEl = this.element.querySelector(".compaction-content")!;
  }

  /** Append one streamed summary chunk to the retained summary. */
  appendContent(text: string): void {
    this.rawContent += text;
    this.scheduleRender();
  }

  /**
   * Apply the `summary` patch of a `compaction_update`: omitted keeps the
   * current summary, `null` and `[]` clear it, a non-empty array replaces it.
   */
  setSummary(summary: string[] | null | undefined): void {
    if (summary === undefined) return;
    if (summary === null || summary.length === 0) {
      this.rawContent = "";
    } else {
      this.rawContent = summary.join("\n\n");
    }
    this.scheduleRender();
  }

  /** Transition the block header/content to the given lifecycle status. */
  setStatus(status: string, error?: string): void {
    switch (status) {
      case "in_progress":
        this.setTitle(
          "codicon-loading codicon-modifier-spin",
          "Compacting context…"
        );
        this.detailsEl.setAttribute("open", "");
        this.setError(error);
        break;
      case "completed":
        this.setTitle("codicon-check", "Context Compacted");
        this.detailsEl.removeAttribute("open");
        this.setError(undefined);
        this.render();
        break;
      case "failed":
        this.setTitle("codicon-error", "Compaction Failed");
        this.detailsEl.setAttribute("open", "");
        this.setError(error);
        this.render();
        break;
      case "cancelled":
        this.setTitle("codicon-circle-slash", "Compaction Cancelled");
        this.detailsEl.removeAttribute("open");
        this.setError(undefined);
        this.render();
        break;
      default:
        this.setTitle("codicon-info", `Compaction (${status})`);
        this.setError(error);
        this.render();
        break;
    }
  }

  private setTitle(iconClass: string, title: string): void {
    this.iconEl.innerHTML = `<span class="codicon ${iconClass}"></span>`;
    this.titleEl.textContent = title;
  }

  private setError(error?: string): void {
    if (error) {
      this.errorEl.textContent = error;
      this.errorEl.removeAttribute("hidden");
    } else {
      this.errorEl.textContent = "";
      this.errorEl.setAttribute("hidden", "");
    }
  }

  private scheduleRender(): void {
    if (this.pendingRenderCancel) return;
    const win = this.ctx.win;
    if (typeof win.requestAnimationFrame === "function") {
      const id = win.requestAnimationFrame(() => {
        this.pendingRenderCancel = null;
        this.render();
      });
      this.pendingRenderCancel = () => win.cancelAnimationFrame(id);
    } else {
      // Environments without rAF render synchronously to preserve semantics.
      this.render();
    }
  }

  private render(): void {
    if (this.pendingRenderCancel) {
      this.pendingRenderCancel();
      this.pendingRenderCancel = null;
    }
    this.contentEl.innerHTML = marked.parse(this.rawContent) as string;
    highlightCodeBlocks(this.contentEl, {
      skipLast: hasUnclosedFence(this.rawContent),
    });
  }
}
