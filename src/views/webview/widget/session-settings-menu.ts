/**
 * Cascading "Session Settings" menu.
 *
 * Level 1 lists every session attribute (mode, model, thought level, custom
 * config) with its current value; hovering or clicking a row opens level 2
 * with the selectable options. Item descriptions are delegated to the shared
 * {@link ItemDescPopover}, which avoids both panels.
 *
 * The menus are appended to `document.body` and positioned with
 * `position: fixed` so they can escape a narrow sidebar in every direction.
 */

import type { WebviewContext } from "../context";
import type { DropdownOption, SessionAttributeDescriptor } from "../types";
import {
  getItemDescPopover,
  hideItemDescPopover,
  type DescDirection,
  type PopoverRect,
} from "./desc-popover";
import { TooltipManager } from "./tooltip";

const VIEWPORT_PADDING_PX = 8;
const PANEL_GAP_PX = 6;
const MIN_SUBMENU_SIDE_WIDTH_PX = 150;
const MIN_SUBMENU_VERT_HEIGHT_PX = 88;
const MENU1_MAX_HEIGHT_PX = 360;
const MENU2_MAX_WIDTH_PX = 260;
const MENU2_BACKDROP_MAX_WIDTH_PX = 280;
const MENU2_MAX_HEIGHT_PX = 320;
const ROW_ALIGN_OFFSET_PX = 4;
const HOVER_SWITCH_DELAY_MS = 80;
const DIAGONAL_SAMPLE_THRESHOLD_PX = 2;
const DIAGONAL_PROJECTION_MARGIN_PX = 24;

type Menu2Placement = "right" | "left" | "above" | "below" | "drilldown";

const DESC_DIRECTIONS: Record<Menu2Placement, DescDirection[]> = {
  right: ["right", "above", "below", "left"],
  left: ["left", "above", "below", "right"],
  above: ["above", "right", "left", "below"],
  below: ["below", "right", "left", "above"],
  drilldown: ["right", "left", "above", "below"],
};

interface PointerSample {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

interface PanelBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SessionSettingsMenuCallbacks {
  /** A menu-2 option was chosen. */
  onSelect: (attribute: SessionAttributeDescriptor, optionId: string) => void;
  /** The star icon of a menu-2 option was clicked. */
  onStarToggle: (
    attribute: SessionAttributeDescriptor,
    optionId: string,
    isStarred: boolean
  ) => void;
  /** The menu opened; used to close competing toolbar dropdowns. */
  onOpen?: () => void;
}

/**
 * Owns the trigger button state plus both cascading panels.
 */
export class SessionSettingsMenu {
  private readonly doc: Document;
  private readonly trigger: HTMLElement;
  private readonly triggerWrapper: HTMLElement;
  private readonly callbacks: SessionSettingsMenuCallbacks;

  private menu1El?: HTMLElement;
  private menu2El?: HTMLElement;
  private attributes: SessionAttributeDescriptor[] = [];
  private attributesSignature = "";

  private openState = false;
  private activeKey: string | null = null;
  private placement: Menu2Placement | null = null;
  private menu1Bounds: PanelBounds | null = null;
  private isDrilldown = false;
  private triggerTitle: string | null = null;
  private hoverTimer: number | null = null;
  private lastPointer: PointerSample | null = null;

  private readonly onDocumentClick = (event: Event): void => {
    const target = event.target as Node | null;
    if (!target) return;
    if (
      this.triggerWrapper.contains(target) ||
      this.menu1El?.contains(target) ||
      this.menu2El?.contains(target)
    ) {
      return;
    }
    this.close();
  };

  private readonly onDocumentKeyDown = (event: KeyboardEvent): void => {
    this.handleKeyDown(event);
  };

  private readonly onMenu1MouseMove = (event: MouseEvent): void => {
    const previous = this.lastPointer;
    this.lastPointer = {
      x: event.clientX,
      y: event.clientY,
      dx: previous ? event.clientX - previous.x : 0,
      dy: previous ? event.clientY - previous.y : 0,
    };
  };

  constructor(
    private readonly ctx: WebviewContext,
    options: {
      trigger: HTMLElement;
      triggerWrapper: HTMLElement;
    } & SessionSettingsMenuCallbacks
  ) {
    this.doc = ctx.doc;
    this.trigger = options.trigger;
    this.triggerWrapper = options.triggerWrapper;
    this.callbacks = {
      onSelect: options.onSelect,
      onStarToggle: options.onStarToggle,
      onOpen: options.onOpen,
    };

    this.trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      this.toggle();
    });
  }

  // -------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------

  /**
   * Replace the attribute model. Renders lazily while closed; an open menu is
   * only rebuilt when the visible content actually changed, so a relayout
   * (resize, context-usage update) cannot drop the hovered/focused row.
   */
  setAttributes(attributes: SessionAttributeDescriptor[]): void {
    this.attributes = attributes;
    if (!this.openState) return;

    const signature = attributeSignature(attributes);
    if (signature === this.attributesSignature) {
      this.reposition();
      return;
    }
    this.attributesSignature = signature;

    hideItemDescPopover(this.doc);
    this.renderMenu1();

    if (!this.activeKey) {
      this.positionMenu1();
      return;
    }
    this.setRowExpanded(this.activeKey);

    const active = attributes.find((attr) => attr.key === this.activeKey);
    if (!active) {
      this.hideMenu2();
      this.positionMenu1();
      return;
    }
    this.renderMenu2(active);
    if (!this.isDrilldown) this.positionMenu1();
    this.positionMenu2(active);
  }

  toggle(): void {
    if (this.openState) this.close({ focusTrigger: true });
    else this.open();
  }

  open(): void {
    if (this.openState) return;
    this.ensureDom();
    this.openState = true;
    this.activeKey = null;
    this.placement = null;
    this.isDrilldown = false;
    this.lastPointer = null;

    this.triggerWrapper.classList.add("open");
    this.trigger.setAttribute("aria-expanded", "true");
    this.triggerTitle = this.trigger.getAttribute("acp-title");
    this.trigger.removeAttribute("acp-title");
    TooltipManager.hideActive(this.doc);

    this.callbacks.onOpen?.();

    this.renderMenu1();
    this.attributesSignature = attributeSignature(this.attributes);
    if (this.menu1El) {
      this.menu1El.classList.add("visible");
      this.menu1El.style.display = "";
    }
    this.positionMenu1();
    this.focusFirstRow();

    this.doc.addEventListener("click", this.onDocumentClick);
    this.doc.addEventListener("keydown", this.onDocumentKeyDown);
    this.menu1El?.addEventListener("mousemove", this.onMenu1MouseMove);
    this.menu2El?.addEventListener("mouseenter", this.cancelHoverSwitch);
  }

  /**
   * Close the menu. `focusTrigger` returns keyboard focus to the entry button
   * (Escape / select); pointer-driven closes leave focus where the user put it.
   */
  close(options?: { focusTrigger?: boolean }): void {
    if (!this.openState) return;
    this.openState = false;
    this.cancelHoverSwitch();
    hideItemDescPopover(this.doc);
    this.hideMenu2();
    this.menu1El?.classList.remove("visible");
    this.triggerWrapper.classList.remove("open");
    this.trigger.setAttribute("aria-expanded", "false");
    if (this.triggerTitle !== null) {
      this.trigger.setAttribute("acp-title", this.triggerTitle);
      this.triggerTitle = null;
    }
    this.doc.removeEventListener("click", this.onDocumentClick);
    this.doc.removeEventListener("keydown", this.onDocumentKeyDown);
    this.menu1El?.removeEventListener("mousemove", this.onMenu1MouseMove);
    this.menu2El?.removeEventListener("mouseenter", this.cancelHoverSwitch);
    if (options?.focusTrigger) this.trigger.focus();
  }

  /** Re-anchor both panels after the toolbar relayouts behind the menu. */
  reposition(): void {
    if (!this.openState) return;
    if (!this.isDrilldown) this.positionMenu1();
    const active = this.activeKey
      ? this.attributes.find((attr) => attr.key === this.activeKey)
      : undefined;
    if (active) this.positionMenu2(active);
  }

  dispose(): void {
    this.close();
    this.menu1El?.remove();
    this.menu2El?.remove();
    this.menu1El = undefined;
    this.menu2El = undefined;
  }

  // -------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------

  private ensureDom(): void {
    if (this.menu1El) return;
    const menu1 = this.doc.createElement("div");
    menu1.className = "session-settings-popover session-settings-menu";
    menu1.setAttribute("role", "menu");
    menu1.setAttribute("aria-label", "Session settings");
    menu1.addEventListener("click", (event) => event.stopPropagation());
    this.menu1El = menu1;
    this.doc.body.appendChild(menu1);

    const menu2 = this.doc.createElement("div");
    menu2.className = "session-settings-popover session-settings-submenu";
    menu2.setAttribute("role", "menu");
    menu2.addEventListener("click", (event) => event.stopPropagation());
    menu2.addEventListener("scroll", () => hideItemDescPopover(this.doc));
    this.menu2El = menu2;
    this.doc.body.appendChild(menu2);
  }

  private renderMenu1(): void {
    const menu1 = this.menu1El;
    if (!menu1) return;
    menu1.textContent = "";

    const header = this.doc.createElement("div");
    header.className = "session-settings-menu-header";
    header.textContent = "Session Settings";
    menu1.appendChild(header);

    const list = this.doc.createElement("div");
    list.className = "session-settings-menu-list";
    for (const attribute of this.attributes) {
      list.appendChild(this.createAttributeRow(attribute));
    }
    menu1.appendChild(list);
  }

  private createAttributeRow(
    attribute: SessionAttributeDescriptor
  ): HTMLElement {
    const row = this.doc.createElement("div");
    row.className = "session-settings-item";
    row.setAttribute("role", "menuitem");
    row.setAttribute("aria-haspopup", "menu");
    row.setAttribute("aria-expanded", "false");
    row.setAttribute("data-attr-key", attribute.key);
    row.tabIndex = -1;

    const icon = this.doc.createElement("span");
    icon.className = `session-settings-item-icon codicon ${
      attribute.iconClass ?? "codicon-symbol-property"
    }`;
    icon.setAttribute("aria-hidden", "true");
    row.appendChild(icon);

    const text = this.doc.createElement("div");
    text.className = "session-settings-item-text";

    const title = this.doc.createElement("div");
    title.className = "session-settings-item-title";
    title.textContent = attribute.label;
    text.appendChild(title);

    const value = this.doc.createElement("div");
    value.className = "session-settings-item-value";
    value.textContent = attribute.currentLabel;
    text.appendChild(value);

    row.appendChild(text);

    const chevron = this.doc.createElement("span");
    chevron.className =
      "session-settings-item-chevron codicon codicon-chevron-right";
    chevron.setAttribute("aria-hidden", "true");
    row.appendChild(chevron);

    row.addEventListener("click", (event) => {
      event.stopPropagation();
      this.openMenu2(attribute.key);
    });
    row.addEventListener("mouseenter", () => {
      this.handleRowHover(attribute.key);
    });

    return row;
  }

  private renderMenu2(attribute: SessionAttributeDescriptor): void {
    const menu2 = this.menu2El;
    if (!menu2) return;
    hideItemDescPopover(this.doc);
    menu2.textContent = "";
    menu2.setAttribute("aria-label", attribute.label);

    if (this.isDrilldown) {
      const back = this.doc.createElement("button");
      back.type = "button";
      back.className = "session-settings-back";
      const chevron = this.doc.createElement("span");
      chevron.className = "codicon codicon-chevron-left";
      chevron.setAttribute("aria-hidden", "true");
      back.appendChild(chevron);
      const label = this.doc.createElement("span");
      label.textContent = attribute.label;
      back.appendChild(label);
      back.addEventListener("click", (event) => {
        event.stopPropagation();
        this.collapseMenu2();
      });
      menu2.appendChild(back);
    }

    const list = this.doc.createElement("div");
    list.className = "session-settings-submenu-list";
    for (const option of attribute.options) {
      list.appendChild(this.createOptionRow(attribute, option));
    }
    menu2.appendChild(list);
  }

  private createOptionRow(
    attribute: SessionAttributeDescriptor,
    option: DropdownOption
  ): HTMLElement {
    if (option.type === "divider") {
      const divider = this.doc.createElement("div");
      divider.className = "dropdown-divider";
      return divider;
    }
    if (option.type === "header") {
      const header = this.doc.createElement("div");
      header.className = "dropdown-header";
      header.textContent = option.name;
      return header;
    }

    const selected = option.id === attribute.currentValue;

    const row = this.doc.createElement("div");
    row.className = "dropdown-item";
    if (selected) row.classList.add("selected");
    row.setAttribute("role", "menuitemradio");
    row.setAttribute("aria-checked", selected ? "true" : "false");
    row.setAttribute("data-id", option.id);
    row.tabIndex = -1;

    const check = this.doc.createElement("span");
    check.className = "dropdown-item-check codicon codicon-check";
    check.setAttribute("aria-hidden", "true");
    row.appendChild(check);

    const label = this.doc.createElement("span");
    label.className = "dropdown-item-label";
    label.textContent = option.name;
    row.appendChild(label);

    if (option.canStar) {
      const star = this.doc.createElement("span");
      star.className = `dropdown-item-star codicon codicon-${
        option.isStarred ? "star-full" : "star-empty"
      }`;
      star.setAttribute("acp-title", option.isStarred ? "Unstar" : "Star");
      star.addEventListener("click", (event) => {
        event.stopPropagation();
        hideItemDescPopover(this.doc);
        this.callbacks.onStarToggle(attribute, option.id, !option.isStarred);
      });
      row.appendChild(star);
    }

    row.addEventListener("click", (event) => {
      event.stopPropagation();
      this.callbacks.onSelect(attribute, option.id);
      this.close({ focusTrigger: true });
    });

    const description = option.description;
    if (description) {
      row.addEventListener("mouseenter", () => {
        this.showOptionDescription(row, description);
      });
      row.addEventListener("mouseleave", () => {
        hideItemDescPopover(this.doc);
      });
    } else {
      row.addEventListener("mouseenter", () => {
        hideItemDescPopover(this.doc);
      });
    }

    return row;
  }

  private showOptionDescription(row: HTMLElement, description: string): void {
    const menu2 = this.menu2El;
    if (!menu2) return;
    const obstacles: PopoverRect[] = [menu2.getBoundingClientRect()];
    if (!this.isDrilldown && this.menu1Bounds) {
      obstacles.unshift({ ...this.menu1Bounds });
    }
    const dirs = this.placement
      ? DESC_DIRECTIONS[this.placement]
      : DESC_DIRECTIONS.right;
    getItemDescPopover(this.doc).show(
      row,
      description,
      menu2.getBoundingClientRect(),
      obstacles,
      dirs
    );
  }

  // -------------------------------------------------------------------
  // Level-2 open / close
  // -------------------------------------------------------------------

  private openMenu2(key: string): void {
    const attribute = this.attributes.find((attr) => attr.key === key);
    if (!attribute) return;
    this.cancelHoverSwitch();
    this.ensureDom();

    this.activeKey = key;
    this.setRowExpanded(key);

    const menu2 = this.menu2El;
    if (!menu2) return;
    // Render before measuring: the drill-down flag decides whether the back
    // button occupies space.
    this.isDrilldown = this.computeDrilldown();
    this.renderMenu2(attribute);
    menu2.classList.add("visible");
    this.positionMenu2(attribute);
  }

  private hideMenu2(): void {
    this.activeKey = null;
    this.placement = null;
    this.isDrilldown = false;
    hideItemDescPopover(this.doc);
    if (this.menu2El) {
      this.menu2El.classList.remove("visible");
      this.menu2El.textContent = "";
    }
    if (this.menu1El) this.menu1El.style.display = "";
    this.setRowExpanded(null);
  }

  private collapseMenu2(): void {
    const previous = this.activeKey;
    this.hideMenu2();
    if (!this.openState) return;
    this.positionMenu1();
    const row = previous
      ? this.menu1El?.querySelector<HTMLElement>(
          `[data-attr-key="${previous}"]`
        )
      : null;
    row?.focus();
  }

  private setRowExpanded(key: string | null): void {
    const rows = this.menu1El?.querySelectorAll<HTMLElement>(
      ".session-settings-item"
    );
    if (!rows) return;
    rows.forEach((row) => {
      const expanded = row.getAttribute("data-attr-key") === key;
      row.setAttribute("aria-expanded", expanded ? "true" : "false");
      row.classList.toggle("active", expanded);
    });
  }

  private handleRowHover(key: string): void {
    if (this.activeKey === key) return;
    // Drill-down replaces level 1 with level 2, so hovering must not switch
    // panels under the pointer.
    if (this.isDrilldown) return;
    this.cancelHoverSwitch();

    if (this.shouldDelayHoverSwitch()) {
      this.hoverTimer = setTimeout(() => {
        this.hoverTimer = null;
        this.openMenu2(key);
      }, HOVER_SWITCH_DELAY_MS) as unknown as number;
      return;
    }
    this.openMenu2(key);
  }

  private readonly cancelHoverSwitch = (): void => {
    if (this.hoverTimer === null) return;
    clearTimeout(this.hoverTimer);
    this.hoverTimer = null;
  };

  /**
   * Guard against accidentally switching panels when the pointer merely
   * grazes a neighbouring row on its way to the open level-2 panel.
   */
  private shouldDelayHoverSwitch(): boolean {
    if (this.placement !== "left" && this.placement !== "right") return false;
    const menu2 = this.menu2El;
    const sample = this.lastPointer;
    if (!menu2 || !sample) return false;

    const towardMenu2 =
      this.placement === "right"
        ? sample.dx > DIAGONAL_SAMPLE_THRESHOLD_PX
        : sample.dx < -DIAGONAL_SAMPLE_THRESHOLD_PX;
    if (!towardMenu2) return false;

    const rect = menu2.getBoundingClientRect();
    const projectedY = sample.y + sample.dy;
    return (
      projectedY >= rect.top - DIAGONAL_PROJECTION_MARGIN_PX &&
      projectedY <= rect.bottom + DIAGONAL_PROJECTION_MARGIN_PX
    );
  }

  // -------------------------------------------------------------------
  // Keyboard navigation
  // -------------------------------------------------------------------

  private handleKeyDown(event: KeyboardEvent): void {
    const key = event.key;
    if (key === "Escape") {
      event.preventDefault();
      if (this.activeKey) this.collapseMenu2();
      else this.close({ focusTrigger: true });
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      this.moveFocus(key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (key === "ArrowRight") {
      const row = this.currentRow();
      if (row) {
        event.preventDefault();
        this.openMenu2(row.getAttribute("data-attr-key") ?? "");
        this.focusFirstMenu2Option();
      }
      return;
    }
    if (key === "Enter") {
      const active = this.doc.activeElement as HTMLElement | null;
      if (active && this.menu2El?.contains(active)) {
        const option = active.closest<HTMLElement>(".dropdown-item");
        if (option) {
          event.preventDefault();
          option.click();
        }
        return;
      }
      const row = this.currentRow();
      if (row) {
        event.preventDefault();
        this.openMenu2(row.getAttribute("data-attr-key") ?? "");
        this.focusFirstMenu2Option();
      }
      return;
    }
    if (key === "ArrowLeft" && this.activeKey) {
      event.preventDefault();
      this.collapseMenu2();
    }
  }

  private currentRow(): HTMLElement | null {
    const active = this.doc.activeElement as HTMLElement | null;
    if (!active) return null;
    return active.closest<HTMLElement>(".session-settings-item");
  }

  private focusableItems(): HTMLElement[] {
    const layer = this.activeKey && this.menu2El ? this.menu2El : this.menu1El;
    if (!layer) return [];
    return Array.from(layer.querySelectorAll<HTMLElement>('[tabindex="-1"]'));
  }

  private moveFocus(delta: number): void {
    const items = this.focusableItems();
    if (items.length === 0) return;
    const active = this.doc.activeElement as HTMLElement | null;
    const index = active ? items.indexOf(active) : -1;
    const next =
      index < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : (index + delta + items.length) % items.length;
    items[next].focus();
  }

  private focusFirstRow(): void {
    const first = this.menu1El?.querySelector<HTMLElement>(
      '.session-settings-item[tabindex="-1"]'
    );
    first?.focus();
  }

  private focusFirstMenu2Option(): void {
    const first = this.menu2El?.querySelector<HTMLElement>(
      '.dropdown-item[tabindex="-1"]'
    );
    first?.focus();
  }

  // -------------------------------------------------------------------
  // Positioning
  // -------------------------------------------------------------------

  private computeDrilldown(): boolean {
    const bounds = this.measureMenu1Bounds();
    const viewportWidth = this.viewportWidth();
    const viewportHeight = this.viewportHeight();
    const rightSpace =
      viewportWidth - bounds.right - VIEWPORT_PADDING_PX - PANEL_GAP_PX;
    const leftSpace = bounds.left - VIEWPORT_PADDING_PX - PANEL_GAP_PX;
    const aboveSpace = bounds.top - VIEWPORT_PADDING_PX - PANEL_GAP_PX;
    const belowSpace =
      viewportHeight - bounds.bottom - VIEWPORT_PADDING_PX - PANEL_GAP_PX;
    return (
      Math.max(leftSpace, rightSpace) < MIN_SUBMENU_SIDE_WIDTH_PX &&
      Math.max(aboveSpace, belowSpace) < MIN_SUBMENU_VERT_HEIGHT_PX
    );
  }

  private measureMenu1Bounds(): PanelBounds {
    if (this.menu1Bounds) return this.menu1Bounds;
    const rect = this.trigger.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  }

  private viewportWidth(): number {
    return this.ctx.win.innerWidth || 800;
  }

  private viewportHeight(): number {
    return this.ctx.win.innerHeight || 600;
  }

  private positionMenu1(): void {
    const menu1 = this.menu1El;
    if (!menu1) return;

    const viewportWidth = this.viewportWidth();
    const viewportHeight = this.viewportHeight();
    const padding = VIEWPORT_PADDING_PX;
    const gap = PANEL_GAP_PX;
    const triggerRect = this.trigger.getBoundingClientRect();

    if (menu1.style.display === "none") menu1.style.display = "";
    menu1.style.maxHeight = "";
    menu1.style.maxWidth = "";
    menu1.classList.add("visible");
    menu1.style.visibility = "hidden";
    menu1.style.left = "-9999px";
    menu1.style.top = "-9999px";

    const measured = menu1.getBoundingClientRect();
    const width = measured.width;
    const height = measured.height;

    const spaceAbove = triggerRect.top - padding - gap;
    const spaceBelow = viewportHeight - triggerRect.bottom - padding - gap;

    let top: number;
    let maxHeight: number;
    if (spaceAbove >= height || spaceAbove >= spaceBelow) {
      maxHeight = Math.min(MENU1_MAX_HEIGHT_PX, spaceAbove);
      top = Math.max(
        padding,
        triggerRect.top - gap - Math.min(height, maxHeight)
      );
    } else {
      maxHeight = Math.min(MENU1_MAX_HEIGHT_PX, spaceBelow);
      top = triggerRect.bottom + gap;
    }

    let left = clamp(
      triggerRect.left,
      padding,
      viewportWidth - width - padding
    );

    // Middle dead zone: nudge the panel towards the closer edge so a side
    // cascade of at least MIN_SUBMENU_SIDE_WIDTH_PX becomes possible.
    const leftSpace = left - padding - gap;
    const rightSpace = viewportWidth - (left + width) - padding - gap;
    if (
      Math.max(leftSpace, rightSpace) < MIN_SUBMENU_SIDE_WIDTH_PX &&
      viewportWidth - 2 * padding - gap - width >= MIN_SUBMENU_SIDE_WIDTH_PX
    ) {
      const candLeftForRight = Math.max(
        padding,
        Math.min(
          left,
          viewportWidth - padding - gap - MIN_SUBMENU_SIDE_WIDTH_PX - width
        )
      );
      const candLeftForLeft = Math.min(
        viewportWidth - width - padding,
        Math.max(left, padding + MIN_SUBMENU_SIDE_WIDTH_PX + gap)
      );
      left =
        Math.abs(candLeftForRight - left) <= Math.abs(candLeftForLeft - left)
          ? candLeftForRight
          : candLeftForLeft;
      left = clamp(
        left,
        padding,
        Math.max(padding, viewportWidth - width - padding)
      );
    }

    menu1.style.maxHeight = `${Math.max(0, maxHeight)}px`;
    menu1.style.left = `${Math.floor(left)}px`;
    menu1.style.top = `${Math.floor(top)}px`;
    menu1.style.visibility = "";

    // The panel scrolls once it hits maxHeight, so cache the *visible* box.
    // Using the unclamped content height would make neighbours believe the
    // panel extends past the viewport and flip/reject valid placements.
    const visibleHeight = Math.min(height, Math.max(0, maxHeight));
    this.menu1Bounds = {
      left,
      top,
      right: left + width,
      bottom: top + visibleHeight,
      width,
      height: visibleHeight,
    };
  }

  private positionMenu2(attribute: SessionAttributeDescriptor): void {
    const menu2 = this.menu2El;
    if (!menu2) return;

    const viewportWidth = this.viewportWidth();
    const viewportHeight = this.viewportHeight();
    const padding = VIEWPORT_PADDING_PX;
    const gap = PANEL_GAP_PX;
    const bounds = this.measureMenu1Bounds();

    const rowRect = this.rowRect(attribute.key, bounds);
    const rightSpace = viewportWidth - bounds.right - padding - gap;
    const leftSpace = bounds.left - padding - gap;
    const aboveSpace = bounds.top - padding - gap;
    const belowSpace = viewportHeight - bounds.bottom - padding - gap;

    const maxSide = Math.max(leftSpace, rightSpace);
    const maxVertical = Math.max(aboveSpace, belowSpace);

    // The drill-down decision can change after a resize: keep the rendered
    // back button in sync before measuring.
    const drilldown =
      maxSide < MIN_SUBMENU_SIDE_WIDTH_PX &&
      maxVertical < MIN_SUBMENU_VERT_HEIGHT_PX;
    if (drilldown !== this.isDrilldown) {
      this.isDrilldown = drilldown;
      this.renderMenu2(attribute);
    }

    menu2.style.maxWidth = "";
    menu2.style.maxHeight = "";
    menu2.style.visibility = "hidden";
    menu2.style.left = "-9999px";
    menu2.style.top = "-9999px";

    let placement: Menu2Placement;
    let left: number;
    let top: number;
    let maxWidth = MENU2_MAX_WIDTH_PX;
    let maxHeight = viewportHeight - 2 * padding;

    if (maxSide >= MIN_SUBMENU_SIDE_WIDTH_PX) {
      const side = rightSpace >= leftSpace ? "right" : "left";
      const sideSpace = side === "right" ? rightSpace : leftSpace;
      maxWidth = Math.min(MENU2_MAX_WIDTH_PX, sideSpace);
      menu2.style.maxWidth = `${Math.max(0, Math.floor(maxWidth))}px`;
      menu2.style.maxHeight = `${Math.floor(maxHeight)}px`;
      const measured = menu2.getBoundingClientRect();
      const width = measured.width;
      const height = measured.height;
      placement = side;
      left = side === "right" ? bounds.right + gap : bounds.left - gap - width;
      top = clamp(
        rowRect.top - ROW_ALIGN_OFFSET_PX,
        padding,
        Math.max(padding, viewportHeight - height - padding)
      );
    } else if (maxVertical >= MIN_SUBMENU_VERT_HEIGHT_PX) {
      const vertical = aboveSpace >= belowSpace ? "above" : "below";
      const verticalSpace = vertical === "above" ? aboveSpace : belowSpace;
      maxHeight = Math.min(MENU2_MAX_HEIGHT_PX, verticalSpace);
      maxWidth = Math.min(
        MENU2_BACKDROP_MAX_WIDTH_PX,
        viewportWidth - 2 * padding
      );
      menu2.style.maxWidth = `${Math.max(0, Math.floor(maxWidth))}px`;
      menu2.style.maxHeight = `${Math.max(0, Math.floor(maxHeight))}px`;
      const measured = menu2.getBoundingClientRect();
      const width = measured.width;
      const height = measured.height;
      placement = vertical;
      top =
        vertical === "above"
          ? Math.max(padding, bounds.top - gap - height)
          : bounds.bottom + gap;
      left = clamp(
        bounds.left,
        padding,
        Math.max(padding, viewportWidth - width - padding)
      );
    } else {
      // Drill-down: level 1 is already hidden by the caller; reuse its cached
      // bounds so the panel does not jump.
      placement = "drilldown";
      maxHeight = Math.min(MENU2_MAX_HEIGHT_PX, viewportHeight - 2 * padding);
      maxWidth = Math.min(
        MENU2_BACKDROP_MAX_WIDTH_PX,
        viewportWidth - 2 * padding
      );
      menu2.style.maxWidth = `${Math.max(0, Math.floor(maxWidth))}px`;
      menu2.style.maxHeight = `${Math.max(0, Math.floor(maxHeight))}px`;
      const measured = menu2.getBoundingClientRect();
      const width = measured.width;
      const height = measured.height;
      left = clamp(
        bounds.left,
        padding,
        Math.max(padding, viewportWidth - width - padding)
      );
      top = clamp(
        bounds.top,
        padding,
        Math.max(padding, viewportHeight - height - padding)
      );
    }

    left = clamp(left, padding, Math.max(padding, viewportWidth - 40));
    top = clamp(top, padding, Math.max(padding, viewportHeight - 40));

    menu2.style.left = `${Math.floor(left)}px`;
    menu2.style.top = `${Math.floor(top)}px`;
    menu2.style.visibility = "";
    menu2.classList.add("visible");

    this.placement = placement;
    if (this.menu1El) {
      this.menu1El.style.display = placement === "drilldown" ? "none" : "";
    }
  }

  private rowRect(key: string, fallback: PanelBounds): PopoverRect {
    const row = this.menu1El?.querySelector<HTMLElement>(
      `[data-attr-key="${key}"]`
    );
    if (!row) return { ...fallback };
    return row.getBoundingClientRect();
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/**
 * Cheap content signature: covers everything menu 1 / menu 2 render, so an
 * unchanged model can skip the DOM rebuild entirely.
 */
function attributeSignature(attributes: SessionAttributeDescriptor[]): string {
  return attributes
    .map(
      (attribute) =>
        `${attribute.key}\u0001${attribute.label}\u0001${attribute.currentValue}\u0001${attribute.currentLabel}\u0001` +
        attribute.options
          .map(
            (option) =>
              `${option.id}\u0002${option.name}\u0002${option.type ?? "item"}\u0002${
                option.isStarred ? 1 : 0
              }\u0002${option.canStar ? 1 : 0}`
          )
          .join("\u0003")
    )
    .join("\u0004");
}
