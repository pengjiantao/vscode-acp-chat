import { BlockWidget } from "./block-widget";
import type { WebviewContext } from "../context";
import {
  hasUnclosedFence,
  highlightCodeBlocks,
  marked,
} from "../marked-config";

/**
 * Streaming text block. Accumulates markdown content and renders it at most
 * once per animation frame; finalize() always renders synchronously.
 */
export class TextBlock extends BlockWidget {
  private rawContent = "";
  private pendingRenderCancel: (() => void) | null = null;

  constructor(
    ctx: WebviewContext,
    element: HTMLElement,
    contentEl: HTMLElement
  ) {
    super(ctx, element, contentEl, "text:main", "text");
  }

  static create(ctx: WebviewContext): TextBlock {
    const blockEl = ctx.doc.createElement("div");
    blockEl.className = "block block-text";
    return new TextBlock(ctx, blockEl, blockEl);
  }

  appendContent(text: string): void {
    this.rawContent += text;
    this.scheduleRender();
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
    this.contentEl.innerHTML = marked.parse(this.rawContent) as string;
    // Skip the trailing block while its fence is still open mid-stream; it
    // gets highlighted exactly once on the first render after it closes.
    highlightCodeBlocks(this.contentEl, {
      skipLast: hasUnclosedFence(this.rawContent),
    });
    this.element.setAttribute("data-raw-content", this.rawContent);
  }

  finalize(): void {
    if (this.pendingRenderCancel) {
      this.pendingRenderCancel();
      this.pendingRenderCancel = null;
    }
    this.render();
  }

  getRawContent(): string {
    return this.rawContent;
  }
}
