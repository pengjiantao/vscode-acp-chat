import type { PromptHistoryEntry } from "../types";
import { escapeHtml } from "../html-utils";

/**
 * One-line plain-text preview of a recorded entry: text as-is, mentions as
 * `@name`, commands as their `/command` string.
 */
export function entryPreviewLabel(entry: PromptHistoryEntry): string {
  let label = "";
  for (const segment of entry.segments) {
    if (segment.kind === "text") {
      label += segment.text;
    } else if (segment.kind === "mention") {
      label += `@${segment.mention.name}`;
    } else {
      label += segment.command;
    }
  }
  return label.replace(/\s+/g, " ").trim();
}

/**
 * Popup list of an agent's recorded inputs, anchored above the chat input.
 *
 * Opened by ArrowUp from the input panel; ArrowUp/ArrowDown move the
 * selection, Enter/Tab recall the selected entry (via the `onSelect`
 * callback), Escape dismisses. The input keeps focus the whole time so
 * handling stays in the input panel's keydown chain.
 */
export class HistoryPopupComponent {
  private selectedIndex = -1;
  private entries: PromptHistoryEntry[] = [];

  constructor(
    private popupEl: HTMLElement,
    private onSelect: (entry: PromptHistoryEntry) => void
  ) {
    this.setupEventListeners();
  }

  private setupEventListeners(): void {
    this.popupEl.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest(".history-item")) {
        e.preventDefault();
      }
    });

    this.popupEl.addEventListener("click", (e) => {
      const item = (e.target as HTMLElement).closest(".history-item");
      if (item) {
        e.stopPropagation();
        this.selectAt(parseInt(item.getAttribute("data-index") || "0", 10));
      }
    });

    this.popupEl.addEventListener("mouseover", (e) => {
      const item = (e.target as HTMLElement).closest(".history-item");
      if (item) {
        this.selectedIndex = parseInt(
          item.getAttribute("data-index") || "0",
          10
        );
        this.updateSelection();
      }
    });
  }

  // -------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------

  /**
   * Show the popup with the given entries. Callers pass them oldest first
   * (the store's order); they are reversed for display so the newest entry
   * sits at the top and starts selected.
   */
  show(entries: PromptHistoryEntry[]): void {
    if (entries.length === 0) {
      this.hide();
      return;
    }

    this.entries = [...entries].reverse();
    this.selectedIndex = 0;
    this.popupEl.innerHTML = this.entries
      .map((entry, i) => this.renderItem(entry, i))
      .join("");
    this.popupEl.classList.add("visible");
  }

  isVisible(): boolean {
    return this.popupEl.classList.contains("visible");
  }

  /**
   * Handle keydown while the popup is visible.
   * Returns true if the event was consumed (caller should not process it).
   */
  handleKeyDown(e: KeyboardEvent): boolean {
    if (!this.isVisible()) return false;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.selectedIndex = Math.min(
        this.selectedIndex + 1,
        this.entries.length - 1
      );
      this.updateSelection();
      this.scrollSelectedIntoView();
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      this.selectedIndex = Math.max(this.selectedIndex - 1, 0);
      this.updateSelection();
      this.scrollSelectedIntoView();
      return true;
    }
    if (e.key === "Tab" || e.key === "Enter") {
      e.preventDefault();
      this.selectCurrent();
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      this.hide();
      return true;
    }
    return false;
  }

  /** Hide the popup and reset state. */
  hide(): void {
    this.popupEl.classList.remove("visible");
    this.popupEl.innerHTML = "";
    this.entries = [];
    this.selectedIndex = -1;
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private selectCurrent(): void {
    if (this.selectedIndex < 0) {
      this.hide();
      return;
    }
    this.selectAt(this.selectedIndex);
  }

  private selectAt(index: number): void {
    const entry = this.entries[index];
    this.hide();
    if (entry) {
      this.onSelect(entry);
    }
  }

  private renderItem(entry: PromptHistoryEntry, i: number): string {
    const label = entryPreviewLabel(entry);
    return `
      <div class="history-item ${i === this.selectedIndex ? "selected" : ""}" data-index="${i}" role="option" aria-selected="${i === this.selectedIndex}" title="${escapeHtml(label)}">
        <span class="history-item-icon codicon codicon-history"></span>
        <span class="history-item-label">${escapeHtml(label)}</span>
      </div>
    `;
  }

  private updateSelection(): void {
    const items = this.popupEl.querySelectorAll(".history-item");
    items.forEach((item, i) => {
      if (i === this.selectedIndex) {
        item.classList.add("selected");
        item.setAttribute("aria-selected", "true");
      } else {
        item.classList.remove("selected");
        item.setAttribute("aria-selected", "false");
      }
    });
  }

  private scrollSelectedIntoView(): void {
    const selectedItem = this.popupEl.querySelector(".history-item.selected");
    if (selectedItem && typeof selectedItem.scrollIntoView === "function") {
      selectedItem.scrollIntoView({ block: "nearest", behavior: "auto" });
    }
  }
}
