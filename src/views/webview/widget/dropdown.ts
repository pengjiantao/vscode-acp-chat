/**
 * Reusable dropdown widget for the webview.
 *
 * Renders a trigger + popover pair inside a container element. Supports
 * grouped options (headers / dividers), keyboard-less selection, an
 * optional star-toggle action used by the model picker, and floating
 * item-level description popovers.
 */

import { escapeHtml } from "../html-utils";
import type { DropdownOption } from "../types";
import { getItemDescPopover, hideItemDescPopover } from "./desc-popover";
import { TooltipManager } from "./tooltip";

export class Dropdown {
  private element: HTMLElement;
  private trigger: HTMLElement;
  private popover: HTMLElement;
  private labelEl: HTMLElement;
  private options: DropdownOption[] = [];
  private selectedId: string | null = null;
  private onChange?: (id: string) => void;
  private onStarToggle?: (id: string, isStarred: boolean) => void;
  private openState = false;
  private customTitle: string | null = null;

  /** Invoked after the popover opens, so siblings can close themselves. */
  onOpen?: () => void;

  private readonly onDocumentClick = (e: Event): void => {
    if (this.openState && !this.element.contains(e.target as Node)) {
      this.close();
    }
  };

  constructor(
    element: HTMLElement,
    onChange?: (id: string) => void,
    onStarToggle?: (id: string, isStarred: boolean) => void
  ) {
    this.element = element;
    this.onChange = onChange;
    this.onStarToggle = onStarToggle;
    this.trigger = element.querySelector(".dropdown-trigger")!;
    this.popover = element.querySelector(".dropdown-popover")!;
    this.labelEl = element.querySelector(".selected-label")!;
    this.trigger.addEventListener("click", () => {
      this.toggle();
    });

    // Close the popover when clicking outside the dropdown.
    this.element.ownerDocument.addEventListener("click", this.onDocumentClick);

    // Prevent clicks inside the popover from bubbling to the document handler.
    this.popover.addEventListener("click", (e) => e.stopPropagation());
  }

  /**
   * Override the tooltip text (`acp-title`) shown on the root dropdown wrapper
   * element (`this.element`).
   * Pass `null` to revert to the default (selected option name).
   *
   * Note: `acp-title` is applied directly to `this.element` (the container),
   * and is automatically stripped while the popover is open so it never
   * competes with open popovers or item-level hover descriptions.
   */
  setCustomTitle(title: string | null): void {
    this.customTitle = title;
    this.updateTitleAttribute();
  }

  private updateTitleAttribute(): void {
    if (this.openState) {
      this.element.removeAttribute("acp-title");
    } else {
      const option = this.options.find(
        (o) =>
          o.id === this.selectedId &&
          o.type !== "header" &&
          o.type !== "divider"
      );
      const fallbackTitle = option ? option.name : null;
      const titleToSet = this.customTitle || fallbackTitle;
      if (titleToSet) {
        this.element.setAttribute("acp-title", titleToSet);
      } else {
        this.element.removeAttribute("acp-title");
      }
    }
  }

  /**
   * Replace all options and optionally pre-select one.
   */
  setOptions(options: DropdownOption[], selectedId?: string): void {
    const unchanged =
      this.options.length === options.length &&
      this.options.every((previous, index) => {
        const next = options[index];
        return (
          previous.id === next.id &&
          previous.name === next.name &&
          previous.description === next.description &&
          previous.type === next.type &&
          previous.isStarred === next.isStarred &&
          previous.canStar === next.canStar
        );
      });
    if (!unchanged) {
      this.options = options;
      this.renderOptions();
    }
    if (selectedId !== undefined) {
      this.select(selectedId, false);
    }
  }

  /**
   * Select an option by id.
   * @param triggerChange  Whether to fire the `onChange` callback.
   */
  select(id: string, triggerChange = true): void {
    const option = this.options.find(
      (o) => o.id === id && o.type !== "header" && o.type !== "divider"
    );

    if (!option) {
      // The id is not part of the option list anymore (e.g. a model that the
      // provider removed). Display it verbatim instead of silently keeping the
      // previous selection, so the UI never shows a value the session is not
      // actually using.
      this.selectedId = id;
      this.labelEl.textContent = id;
      this.updateTitleAttribute();
      this.markSelected(null);
      return;
    }

    this.selectedId = id;
    this.labelEl.textContent = option.name;
    this.updateTitleAttribute();
    this.markSelected(id);

    if (triggerChange && this.onChange) {
      this.onChange(id);
    }
  }

  /** Highlight the option matching `id`, or clear all highlights if `null`. */
  private markSelected(id: string | null): void {
    const items = this.popover.querySelectorAll(".dropdown-item");
    items.forEach((item) => {
      if (id !== null && item.getAttribute("data-id") === id) {
        item.classList.add("selected");
      } else {
        item.classList.remove("selected");
      }
    });
  }

  /** Return the currently selected option id (or `null`). */
  getValue(): string | null {
    return this.selectedId;
  }

  /** Set the selected value without triggering `onChange`. */
  setValue(id: string): void {
    this.select(id, false);
  }

  /** Toggle the open / closed state. */
  toggle(): void {
    if (this.openState) this.close();
    else this.open();
  }

  /** Whether the popover is currently open. */
  isOpen(): boolean {
    return this.openState;
  }

  /** Open the popover and adjust its position. */
  open(): void {
    this.openState = true;
    this.element.classList.add("open");
    // Strip acp-title on the root wrapper so TooltipManager won't trigger while open
    this.updateTitleAttribute();
    // Force hide any active property tooltip immediately via TooltipManager single source of truth
    TooltipManager.hideActive(this.element.ownerDocument);
    this.onOpen?.();
    this.adjustPosition();
  }

  /** Close the popover. */
  close(): void {
    this.openState = false;
    this.element.classList.remove("open");
    this.popover.style.left = "";
    // Restore acp-title on the root wrapper
    this.updateTitleAttribute();
    this.hideItemDescPopover();
  }

  /** Release the document listener when a dynamic dropdown is removed. */
  dispose(): void {
    if (this.openState) this.close();
    this.element.ownerDocument.removeEventListener(
      "click",
      this.onDocumentClick
    );
  }

  /** Hide the floating item description popover if visible. */
  private hideItemDescPopover(): void {
    hideItemDescPopover(this.element.ownerDocument);
  }

  /**
   * Display a floating description popover next to the hovered option item.
   * Uses zero delay (0ms) on hover and guarantees no overlap with the dropdown.
   */
  private showItemDescPopover(itemEl: HTMLElement, description: string): void {
    if (!this.openState) {
      this.hideItemDescPopover();
      return;
    }

    const anchorRect = this.popover.getBoundingClientRect();
    // The dropdown popover itself is the only obstacle: the description must
    // never cover the menu the user is browsing.
    getItemDescPopover(this.element.ownerDocument).show(
      itemEl,
      description,
      anchorRect,
      [anchorRect],
      ["right", "left", "above", "below"]
    );
  }

  /**
   * Nudge the popover horizontally so it stays within the viewport.
   * Uses `requestAnimationFrame` to measure after the `open` class is applied.
   */
  private adjustPosition(): void {
    const popover = this.popover;
    const rect = this.element.getBoundingClientRect();
    const windowWidth =
      this.element.ownerDocument.defaultView?.innerWidth || window.innerWidth;
    const padding = 12;

    // Reset styles first
    popover.style.left = "0";

    const requestFrame =
      typeof this.element.ownerDocument.defaultView?.requestAnimationFrame ===
      "function"
        ? this.element.ownerDocument.defaultView.requestAnimationFrame.bind(
            this.element.ownerDocument.defaultView
          )
        : (callback: FrameRequestCallback) =>
            this.element.ownerDocument.defaultView?.setTimeout(
              () => callback(Date.now()),
              0
            ) ?? setTimeout(() => callback(Date.now()), 0);

    // Wait for next frame to get accurate width after 'open' class is added.
    requestFrame(() => {
      const popoverRect = popover.getBoundingClientRect();
      const rightEdge = rect.left + popoverRect.width;

      if (rightEdge > windowWidth - padding) {
        const offset = rightEdge - (windowWidth - padding);
        popover.style.left = `-${offset}px`;
      }

      // Check if it overflows the left edge after adjustment
      const newRect = popover.getBoundingClientRect();
      if (newRect.left < padding) {
        popover.style.left = `-${rect.left - padding}px`;
      }
    });
  }

  /**
   * Rebuild the popover DOM from `this.options`.
   * Renders headers, dividers, and selectable items (with optional star).
   */
  private renderOptions(): void {
    this.popover.innerHTML = "";
    this.options.forEach((opt) => {
      if (opt.type === "divider") {
        const divider = this.element.ownerDocument.createElement("div");
        divider.className = "dropdown-divider";
        this.popover.appendChild(divider);
        return;
      }

      if (opt.type === "header") {
        const header = this.element.ownerDocument.createElement("div");
        header.className = "dropdown-header";
        header.textContent = opt.name;
        this.popover.appendChild(header);
        return;
      }

      const item = this.element.ownerDocument.createElement("div");
      item.className = "dropdown-item";
      if (opt.id === this.selectedId) item.classList.add("selected");
      item.setAttribute("data-id", opt.id);

      let starHtml = "";
      if (opt.canStar) {
        const starIcon = opt.isStarred ? "star-full" : "star-empty";
        starHtml = `<span class="dropdown-item-star codicon codicon-${starIcon}" acp-title="${
          opt.isStarred ? "Unstar" : "Star"
        }"></span>`;
      }

      item.innerHTML = `
        <span class="dropdown-item-check codicon codicon-check"></span>
        <span class="dropdown-item-label">${escapeHtml(opt.name)}</span>
        ${starHtml}
      `;

      item.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        if (target.classList.contains("dropdown-item-star")) {
          e.stopPropagation();
          if (this.onStarToggle) {
            this.onStarToggle(opt.id, !opt.isStarred);
          }
          return;
        }
        this.select(opt.id);
        this.close();
      });

      if (opt.description) {
        item.addEventListener("mouseenter", () => {
          this.showItemDescPopover(item, opt.description!);
        });
        item.addEventListener("mouseleave", () => {
          this.hideItemDescPopover();
        });
      } else {
        item.addEventListener("mouseenter", () => {
          this.hideItemDescPopover();
        });
      }

      this.popover.appendChild(item);
    });
  }
}
