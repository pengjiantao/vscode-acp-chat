import * as assert from "assert";
import { JSDOM } from "jsdom";
import {
  getItemDescPopover,
  type PopoverRect,
} from "../views/webview/widget/desc-popover";

function rect(
  left: number,
  top: number,
  width: number,
  height: number
): PopoverRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function intersects(a: PopoverRect, b: PopoverRect): boolean {
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  );
}

interface Desk {
  dom: JSDOM;
  doc: Document;
  item: HTMLElement;
}

/**
 * Prepare a document with a fixed viewport, a stubbed description element
 * (200x60) and one hovered item at `itemRect`.
 */
function setupDesk(
  viewportWidth: number,
  viewportHeight: number,
  itemRect: PopoverRect
): Desk {
  const dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`, {
    url: "https://localhost",
  });
  const doc = dom.window.document;
  Object.defineProperty(dom.window, "innerWidth", {
    configurable: true,
    value: viewportWidth,
  });
  Object.defineProperty(dom.window, "innerHeight", {
    configurable: true,
    value: viewportHeight,
  });

  const item = doc.createElement("div");
  doc.body.appendChild(item);
  item.getBoundingClientRect = () => ({ ...itemRect }) as DOMRect;

  const popover = getItemDescPopover(doc);
  popover.element.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 200,
      height: 60,
      right: 200,
      bottom: 60,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;

  return { dom, doc, item };
}

function placedRect(desk: Desk): PopoverRect {
  const style = getItemDescPopover(desk.doc).element.style;
  return rect(
    Number.parseFloat(style.left),
    Number.parseFloat(style.top),
    200,
    60
  );
}

function assertClean(
  placed: PopoverRect,
  obstacles: PopoverRect[],
  viewportWidth: number,
  viewportHeight: number
): void {
  assert.ok(placed.left >= 8, `left ${placed.left} must respect padding`);
  assert.ok(placed.top >= 8, `top ${placed.top} must respect padding`);
  assert.ok(placed.right <= viewportWidth - 8, "must stay inside the viewport");
  assert.ok(
    placed.bottom <= viewportHeight - 8,
    "must stay inside the viewport"
  );
  for (const obstacle of obstacles) {
    assert.strictEqual(
      intersects(placed, obstacle),
      false,
      `popover ${JSON.stringify(placed)} must not cover ${JSON.stringify(
        obstacle
      )}`
    );
  }
}

suite("item description popover positioning", () => {
  test("places to the right of the anchor on a wide viewport", () => {
    const itemRect = rect(400, 400, 200, 24);
    const anchor = rect(450, 100, 200, 300);
    const desk = setupDesk(1200, 800, itemRect);
    const popover = getItemDescPopover(desk.doc);

    const dir = popover.show(
      desk.item,
      "Long description text",
      anchor,
      [anchor],
      ["right", "left", "above", "below"]
    );

    assert.strictEqual(dir, "right");
    const placed = placedRect(desk);
    assert.strictEqual(placed.left, 656);
    assert.strictEqual(placed.top, 382);
    assertClean(placed, [anchor], 1200, 800);
    assert.ok(popover.element.classList.contains("visible"));
  });

  test("keeps the description on the far side of the level-1 panel", () => {
    // menu1 on the left, menu2 to its right: the description must never fold
    // back over menu1.
    const menu1 = rect(0, 200, 180, 300);
    const menu2 = rect(186, 200, 200, 300);
    const itemRect = rect(200, 220, 150, 20);
    const desk = setupDesk(1200, 800, itemRect);

    const dir = getItemDescPopover(desk.doc).show(
      desk.item,
      "Always ask before making changes",
      menu2,
      [menu1, menu2],
      ["right", "above", "below", "left"]
    );

    assert.strictEqual(dir, "right");
    assertClean(placedRect(desk), [menu1, menu2], 1200, 800);
  });

  test("opens to the left when the right side is taken", () => {
    const menu1 = rect(456, 200, 180, 300);
    const menu2 = rect(250, 200, 200, 300);
    const itemRect = rect(260, 220, 150, 20);
    const desk = setupDesk(800, 800, itemRect);

    const dir = getItemDescPopover(desk.doc).show(
      desk.item,
      "Description",
      menu2,
      [menu1, menu2],
      ["left", "above", "below", "right"]
    );

    assert.strictEqual(dir, "left");
    assert.strictEqual(placedRect(desk).left, 44);
    assertClean(placedRect(desk), [menu1, menu2], 800, 800);
  });

  test("stacks above the level-2 panel in a narrow sidebar", () => {
    // 300px sidebar: both sides are too narrow, so menu2 sits above menu1 and
    // the description is pushed above menu2.
    const menu1 = rect(10, 300, 280, 120);
    const menu2 = rect(10, 220, 240, 74);
    const itemRect = rect(20, 230, 200, 20);
    const desk = setupDesk(300, 600, itemRect);

    const dir = getItemDescPopover(desk.doc).show(
      desk.item,
      "Description",
      menu2,
      [menu1, menu2],
      ["above", "right", "left", "below"]
    );

    assert.strictEqual(dir, "above");
    const placed = placedRect(desk);
    assert.strictEqual(placed.top, 154);
    assertClean(placed, [menu1, menu2], 300, 600);
  });

  test("nudges vertically past a misaligned neighbour", () => {
    const anchor = rect(400, 100, 200, 400);
    const neighbour = rect(700, 495, 200, 200);
    const itemRect = rect(410, 460, 150, 20);
    const desk = setupDesk(1200, 800, itemRect);

    const dir = getItemDescPopover(desk.doc).show(
      desk.item,
      "Description",
      anchor,
      [anchor, neighbour],
      ["right", "left", "above", "below"]
    );

    assert.strictEqual(dir, "right");
    const placed = placedRect(desk);
    assert.strictEqual(placed.top, 431);
    assertClean(placed, [anchor, neighbour], 1200, 800);
  });

  test("hides instead of covering a menu in a cramped viewport", () => {
    const anchor = rect(0, 0, 60, 60);
    const itemRect = rect(10, 10, 30, 10);
    const desk = setupDesk(200, 120, itemRect);
    const popover = getItemDescPopover(desk.doc);

    const dir = popover.show(
      desk.item,
      "Description",
      anchor,
      [anchor],
      ["right", "left", "above", "below"]
    );

    assert.strictEqual(dir, "none");
    assert.strictEqual(popover.element.classList.contains("visible"), false);
  });

  test("falls back to the right for all-zero geometry (JSDOM default)", () => {
    const zero = rect(0, 0, 0, 0);
    const desk = setupDesk(1024, 768, zero);
    const popover = getItemDescPopover(desk.doc);

    const dir = popover.show(
      desk.item,
      "Description",
      zero,
      [zero],
      ["right", "left", "above", "below"]
    );

    assert.strictEqual(dir, "right");
    assert.ok(popover.element.classList.contains("visible"));
  });

  test("shares one floating element per document", () => {
    const desk = setupDesk(1024, 768, rect(0, 0, 10, 10));
    const first = getItemDescPopover(desk.doc);
    const second = getItemDescPopover(desk.doc);
    assert.strictEqual(first, second);
    assert.strictEqual(
      desk.doc.querySelectorAll(".acp-dropdown-item-desc-popover").length,
      1
    );
  });
});
