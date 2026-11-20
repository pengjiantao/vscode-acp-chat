/**
 * Shared collision-aware item description popover.
 *
 * Renders the floating `.acp-dropdown-item-desc-popover` used by both the
 * inline toolbar dropdowns and the cascading "Session Settings" menu.
 * The placer tries a list of preferred directions and accepts the first one
 * whose rectangle fits the viewport and does not intersect any obstacle
 * (open menu panels) inflated by a small buffer.
 */

/** One of the four placement directions supported by the placer. */
export type DescDirection = "left" | "right" | "above" | "below";

/** Minimal rectangle shape accepted by the placer. */
export interface PopoverRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** Off-screen measurement position. */
const OFFSCREEN_MEASURE_POS_PX = -9999;
/** Narrower than this and wrapped descriptions become unreadable. */
export const MIN_DESC_WIDTH_PX = 100;
/** Widest a description popover may ever become. */
export const MAX_DESC_WIDTH_PX = 280;
/** Minimum vertical space accepted for above/below placement. */
const MIN_VERTICAL_SPACE_PX = 40;
const VIEWPORT_PADDING_PX = 8;
const SIDE_GAP_PX = 6;
const NON_OVERLAP_BUFFER_PX = 4;
const DEFAULT_VIEWPORT_W = 800;
const DEFAULT_VIEWPORT_H = 600;
const MAX_OBSTACLE_PASSES = 4;

function toRect(rect: PopoverRect): PopoverRect {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

function makeRect(
  left: number,
  top: number,
  width: number,
  height: number
): PopoverRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

function inflate(rect: PopoverRect, buffer: number): PopoverRect {
  return makeRect(
    rect.left - buffer,
    rect.top - buffer,
    rect.width + buffer * 2,
    rect.height + buffer * 2
  );
}

function intersects(a: PopoverRect, b: PopoverRect): boolean {
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  );
}

function overlapsBandY(a: PopoverRect, b: PopoverRect): boolean {
  return a.top < b.bottom && a.bottom > b.top;
}

function overlapsBandX(a: PopoverRect, b: PopoverRect): boolean {
  return a.left < b.right && a.right > b.left;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

interface PlacementResult {
  left: number;
  top: number;
  maxWidth: number;
}

/**
 * Floating description popover shared per document.
 */
export class ItemDescPopover {
  readonly element: HTMLElement;

  constructor(private readonly doc: Document) {
    let element = doc.querySelector<HTMLElement>(
      ".acp-dropdown-item-desc-popover"
    );
    if (!element) {
      element = doc.createElement("div");
      element.className = "acp-dropdown-item-desc-popover";
      doc.body.appendChild(element);
    }
    this.element = element;
  }

  /** Hide the popover without removing it from the DOM. */
  hide(): void {
    this.element.classList.remove("visible");
    this.element.style.display = "none";
    this.element.style.visibility = "";
  }

  /**
   * Show `text` next to `itemEl`, trying `preferredDirs` in order.
   *
   * @returns the direction that was used, or `"none"` when every candidate
   *          either lacks space or collides with an obstacle.
   */
  show(
    itemEl: HTMLElement,
    text: string,
    anchorRect: PopoverRect,
    obstacles: PopoverRect[],
    preferredDirs: DescDirection[]
  ): DescDirection | "none" {
    const trimmed = text ? text.trim() : "";
    if (!trimmed) {
      this.hide();
      return "none";
    }

    const win = this.doc.defaultView;
    const viewportWidth = win?.innerWidth || DEFAULT_VIEWPORT_W;
    const viewportHeight = win?.innerHeight || DEFAULT_VIEWPORT_H;
    const element = this.element;

    element.textContent = trimmed;
    element.classList.remove("visible");
    element.style.display = "block";
    element.style.visibility = "hidden";
    element.style.left = `${OFFSCREEN_MEASURE_POS_PX}px`;
    element.style.top = `${OFFSCREEN_MEASURE_POS_PX}px`;

    const itemRect = toRect(itemEl.getBoundingClientRect());
    const anchor = toRect(anchorRect);

    for (const dir of preferredDirs) {
      const placed = this.place(
        dir,
        itemRect,
        anchor,
        obstacles,
        viewportWidth,
        viewportHeight
      );
      if (!placed) continue;

      if (placed.maxWidth > 0) {
        element.style.maxWidth = `${Math.floor(placed.maxWidth)}px`;
      }
      element.style.left = `${Math.floor(placed.left)}px`;
      element.style.top = `${Math.floor(placed.top)}px`;
      element.style.visibility = "";
      element.classList.add("visible");
      return dir;
    }

    this.hide();
    return "none";
  }

  private place(
    dir: DescDirection,
    itemRect: PopoverRect,
    anchor: PopoverRect,
    obstacles: PopoverRect[],
    viewportWidth: number,
    viewportHeight: number
  ): PlacementResult | null {
    const buffer = NON_OVERLAP_BUFFER_PX;
    const inflated = obstacles.map((obstacle) => inflate(obstacle, buffer));

    const minViewportX = VIEWPORT_PADDING_PX;
    const maxViewportX = viewportWidth - VIEWPORT_PADDING_PX;
    const minViewportY = VIEWPORT_PADDING_PX;
    const maxViewportY = viewportHeight - VIEWPORT_PADDING_PX;

    let minX = minViewportX;
    let maxX = maxViewportX;
    let minY = minViewportY;
    let maxY = maxViewportY;
    let availW: number;
    let availH: number;

    if (dir === "right" || dir === "left") {
      availH = viewportHeight - VIEWPORT_PADDING_PX * 2;
      if (dir === "right") {
        minX = anchor.right + SIDE_GAP_PX;
        for (const obstacle of obstacles) {
          if (!overlapsBandY(obstacle, itemRect)) continue;
          const boundary = obstacle.left - buffer;
          // Only clip when the neighbour really sits inside the direction we
          // are expanding into; otherwise it is behind us.
          if (boundary > minX) maxX = Math.min(maxX, boundary);
        }
      } else {
        maxX = anchor.left - SIDE_GAP_PX;
        for (const obstacle of obstacles) {
          if (!overlapsBandY(obstacle, itemRect)) continue;
          const boundary = obstacle.right + buffer;
          if (boundary < maxX) minX = Math.max(minX, boundary);
        }
      }
      availW = maxX - minX;
      if (availW < MIN_DESC_WIDTH_PX) return null;
    } else {
      availW = Math.min(
        MAX_DESC_WIDTH_PX,
        viewportWidth - VIEWPORT_PADDING_PX * 2
      );
      if (dir === "above") {
        maxY = anchor.top - SIDE_GAP_PX;
        for (const obstacle of obstacles) {
          if (!overlapsBandX(obstacle, itemRect)) continue;
          const boundary = obstacle.bottom + buffer;
          // A neighbour below the free band must not shrink it to nothing.
          if (boundary <= maxY) minY = Math.max(minY, boundary);
        }
      } else {
        minY = anchor.bottom + SIDE_GAP_PX;
        for (const obstacle of obstacles) {
          if (!overlapsBandX(obstacle, itemRect)) continue;
          const boundary = obstacle.top - buffer;
          if (boundary >= minY) maxY = Math.min(maxY, boundary);
        }
      }
      availH = maxY - minY;
      if (availH < MIN_VERTICAL_SPACE_PX) return null;
    }

    const element = this.element;
    let maxWidth = Math.max(
      MIN_DESC_WIDTH_PX,
      Math.min(MAX_DESC_WIDTH_PX, availW)
    );
    element.style.maxWidth = `${Math.floor(maxWidth)}px`;
    element.style.left = `${OFFSCREEN_MEASURE_POS_PX}px`;
    element.style.top = `${OFFSCREEN_MEASURE_POS_PX}px`;

    const measured = toRect(element.getBoundingClientRect());
    let width = measured.width;
    let height = measured.height;

    let left: number;
    let top: number;
    if (dir === "right") {
      left = minX;
      top = itemRect.top + (itemRect.height - height) / 2;
    } else if (dir === "left") {
      left = maxX - width;
      top = itemRect.top + (itemRect.height - height) / 2;
    } else if (dir === "above") {
      left = anchor.left + (anchor.width - width) / 2;
      top = maxY - height;
    } else {
      left = anchor.left + (anchor.width - width) / 2;
      top = minY;
    }

    const clampX = (value: number): number =>
      clamp(value, minViewportX, Math.max(minViewportX, maxViewportX - width));
    const clampY = (value: number): number =>
      clamp(value, minViewportY, Math.max(minViewportY, maxViewportY - height));
    left = clampX(left);
    top = clampY(top);

    // Slide perpendicular to the preferred direction until the candidate
    // clears the (possibly offset) obstacles, e.g. a narrower menu panel
    // stacked above a wider one.
    for (let pass = 0; pass < MAX_OBSTACLE_PASSES; pass++) {
      const candidate = makeRect(left, top, width, height);
      const hitIndex = inflated.findIndex((obstacle) =>
        intersects(candidate, obstacle)
      );
      if (hitIndex < 0) break;
      const hit = obstacles[hitIndex];

      if (dir === "right" || dir === "left") {
        const aboveTop = hit.top - buffer - height;
        const belowTop = hit.bottom + buffer;
        const canPlaceAbove = aboveTop >= minViewportY;
        const canPlaceBelow = belowTop + height <= maxViewportY;
        if (
          canPlaceAbove &&
          (!canPlaceBelow ||
            Math.abs(aboveTop - top) <= Math.abs(belowTop - top))
        ) {
          top = aboveTop;
        } else if (canPlaceBelow) {
          top = belowTop;
        } else {
          break;
        }
      } else {
        const rightLeft = hit.right + buffer;
        const leftLeft = hit.left - buffer - width;
        const canPlaceRight = rightLeft + width <= maxViewportX;
        const canPlaceLeft = leftLeft >= minViewportX;
        if (
          canPlaceRight &&
          (!canPlaceLeft ||
            Math.abs(rightLeft - left) <= Math.abs(leftLeft - left))
        ) {
          left = rightLeft;
        } else if (canPlaceLeft) {
          left = leftLeft;
        } else {
          break;
        }
      }
      left = clampX(left);
      top = clampY(top);
    }

    // Side placements can still clip a neighbour that only overlaps the
    // candidate's vertical band: shrink to the strict available width once.
    if (dir === "right" || dir === "left") {
      const candidate = makeRect(left, top, width, height);
      const blocked =
        width > 0 &&
        inflated.some((obstacle) => intersects(candidate, obstacle));
      if (blocked) {
        const strict = this.strictSideWidth(
          dir,
          left,
          top,
          height,
          maxX,
          obstacles,
          minViewportX,
          maxViewportX
        );
        if (strict === null) return null;
        maxWidth = strict;
        element.style.maxWidth = `${Math.floor(maxWidth)}px`;
        element.style.left = `${OFFSCREEN_MEASURE_POS_PX}px`;
        element.style.top = `${OFFSCREEN_MEASURE_POS_PX}px`;
        const remeasured = toRect(element.getBoundingClientRect());
        width = remeasured.width;
        height = remeasured.height;
        left = dir === "right" ? minX : maxX - width;
        left = clampX(left);
        top = clampY(top);
      }
    }

    const finalRect = makeRect(left, top, width, height);
    const insideViewport =
      finalRect.left >= minViewportX - 0.5 &&
      finalRect.top >= minViewportY - 0.5 &&
      finalRect.right <= maxViewportX + 0.5 &&
      finalRect.bottom <= maxViewportY + 0.5;
    if (!insideViewport) return null;
    if (
      width > 0 &&
      inflated.some((obstacle) => intersects(finalRect, obstacle))
    ) {
      return null;
    }

    return { left, top, maxWidth };
  }

  /**
   * Strict width for a left/right placement: the distance from the anchored
   * edge to the nearest obstacle boundary inside the candidate's vertical
   * band. `null` when even the minimum readable width does not fit.
   */
  private strictSideWidth(
    dir: "left" | "right",
    left: number,
    top: number,
    height: number,
    maxX: number,
    obstacles: PopoverRect[],
    minViewportX: number,
    maxViewportX: number
  ): number | null {
    const band = makeRect(left, top, 1, height);
    let width: number;
    if (dir === "right") {
      let limit = maxViewportX;
      for (const obstacle of obstacles) {
        if (!overlapsBandY(obstacle, band)) continue;
        if (obstacle.left - NON_OVERLAP_BUFFER_PX > left) {
          limit = Math.min(limit, obstacle.left - NON_OVERLAP_BUFFER_PX);
        }
      }
      width = limit - left;
    } else {
      let limit = minViewportX;
      for (const obstacle of obstacles) {
        if (!overlapsBandY(obstacle, band)) continue;
        if (obstacle.right + NON_OVERLAP_BUFFER_PX < maxX) {
          limit = Math.max(limit, obstacle.right + NON_OVERLAP_BUFFER_PX);
        }
      }
      width = maxX - limit;
    }
    return width >= MIN_DESC_WIDTH_PX ? width : null;
  }
}

const instances = new WeakMap<Document, ItemDescPopover>();

/**
 * Return the per-document description popover, creating it on first use so
 * every widget shares a single floating element.
 */
export function getItemDescPopover(doc: Document): ItemDescPopover {
  let instance = instances.get(doc);
  if (!instance) {
    instance = new ItemDescPopover(doc);
    instances.set(doc, instance);
  }
  return instance;
}

/**
 * Hide the document's description popover without creating it. Widgets call
 * this on every close, and most of them never show a description at all.
 */
export function hideItemDescPopover(doc: Document): void {
  const element = doc.querySelector<HTMLElement>(
    ".acp-dropdown-item-desc-popover"
  );
  if (!element) return;
  element.classList.remove("visible");
  element.style.display = "none";
  element.style.visibility = "";
}
