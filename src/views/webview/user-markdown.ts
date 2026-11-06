import type { AvailableCommand, Mention } from "./types";
import {
  getMentionDisplayLabel,
  type ChipRendererComponent,
} from "./component/chip-renderer";
import { highlightCodeBlocks, userMarked } from "./marked-config";

const SENTINEL_OPEN = "\uE000";
const SENTINEL_CLOSE = "\uE001";
const MENTION_PLACEHOLDER_RE = /__MENTION_(\d+)__/g;
const MENTION_SENTINEL_RE = /\uE000(\d+)\uE001/g;
const COMMAND_RE = /(?<=^|\s)\/[\w-]+(?=\s|$)/g;
const SKIP_SELECTOR = "pre, code, a, .mention-chip, .command-chip";
// NodeFilter.SHOW_TEXT; numeric to avoid relying on a global in tests.
const SHOW_TEXT = 4;

export interface UserMarkdownOptions {
  mentions?: Mention[];
  commands: AvailableCommand[];
  chipRenderer: ChipRendererComponent;
}

/**
 * Render a user message as GFM Markdown into `target`.
 *
 * Mentions arrive as `__MENTION_n__` placeholders. They are swapped for
 * private-use sentinels before parsing so Markdown emphasis (which would
 * otherwise turn `__MENTION_0__` into `<strong>`) cannot touch them, then
 * restored as chips by walking the parsed DOM.
 */
export function renderUserMarkdown(
  target: HTMLElement,
  raw: string,
  options: UserMarkdownOptions
): void {
  const protectedText = raw.replace(
    MENTION_PLACEHOLDER_RE,
    (_match, index: string) => `${SENTINEL_OPEN}${index}${SENTINEL_CLOSE}`
  );

  let html: string;
  try {
    // marked appends a trailing newline to block output; trim it so a plain
    // message's textContent stays byte-for-byte identical to the input.
    html = (userMarked.parse(protectedText) as string).trim();
  } catch (error) {
    console.error("Failed to render user markdown:", error);
    target.textContent = raw;
    return;
  }

  target.innerHTML = html;
  replaceSentinelAttributes(target, options.mentions);
  replaceMentionSentinels(target, options.mentions, options.chipRenderer);
  replaceCommandTokens(target, options.commands, options.chipRenderer);
  highlightCodeBlocks(target);
}

function collectTextNodes(root: HTMLElement): Text[] {
  const walker = root.ownerDocument.createTreeWalker(root, SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  return nodes;
}

/**
 * Clean up sentinels that ended up in element attributes, e.g.
 * `[file](__MENTION_0__)` or `![img](__MENTION_0__)`. Attributes are written
 * back with setAttribute, never via innerHTML.
 */
function replaceSentinelAttributes(
  root: HTMLElement,
  mentions: Mention[] | undefined
): void {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (!attr.value.includes(SENTINEL_OPEN)) continue;

      const next = attr.value.replace(
        MENTION_SENTINEL_RE,
        (_match, index: string) => {
          const mention = mentions?.[Number(index)];
          if (!mention) return "";
          return attributeValueFor(mention, attr.name);
        }
      );

      // An empty href/src triggers default navigation or a bogus request.
      if (next.trim() === "") {
        el.removeAttribute(attr.name);
      } else {
        el.setAttribute(attr.name, next);
      }
    }
  }
}

function attributeValueFor(mention: Mention, attrName: string): string {
  switch (attrName) {
    case "href":
      return mention.path || mention.name;
    case "src":
      return mention.dataUrl || mention.path || mention.name;
    default:
      return getMentionDisplayLabel(mention);
  }
}

function replaceMentionSentinels(
  root: HTMLElement,
  mentions: Mention[] | undefined,
  chipRenderer: ChipRendererComponent
): void {
  const doc = root.ownerDocument;

  for (const node of collectTextNodes(root)) {
    const text = node.nodeValue ?? "";
    if (!text.includes(SENTINEL_OPEN)) continue;

    const skipped = node.parentElement?.closest(SKIP_SELECTOR) != null;
    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    let replaced = false;

    for (const match of text.matchAll(MENTION_SENTINEL_RE)) {
      const start = match.index ?? 0;
      if (start > lastIndex) {
        fragment.append(text.slice(lastIndex, start));
      }

      const mention = mentions?.[Number(match[1])];
      if (!mention) {
        fragment.append(`__MENTION_${match[1]}__`);
      } else if (skipped) {
        fragment.append(getMentionDisplayLabel(mention));
      } else {
        fragment.append(chipRenderer.renderMentionChip(mention, true));
      }
      lastIndex = start + match[0].length;
      replaced = true;
    }

    if (!replaced) continue;
    if (lastIndex < text.length) {
      fragment.append(text.slice(lastIndex));
    }
    node.replaceWith(fragment);
  }
}

function replaceCommandTokens(
  root: HTMLElement,
  commands: AvailableCommand[],
  chipRenderer: ChipRendererComponent
): void {
  if (commands.length === 0) return;

  for (const node of collectTextNodes(root)) {
    if (node.parentElement?.closest(SKIP_SELECTOR)) continue;
    const text = node.nodeValue ?? "";
    if (!text.includes("/")) continue;

    const fragment = root.ownerDocument.createDocumentFragment();
    let lastIndex = 0;
    let replaced = false;

    for (const match of text.matchAll(COMMAND_RE)) {
      const token = match[0];
      const command = commands.find((item) => item.name === token.slice(1));
      if (!command) continue;

      const start = match.index ?? 0;
      if (start > lastIndex) {
        fragment.append(text.slice(lastIndex, start));
      }
      fragment.append(
        chipRenderer.renderCommandChip(token, command.description, true)
      );
      lastIndex = start + token.length;
      replaced = true;
    }

    if (!replaced) continue;
    if (lastIndex < text.length) {
      fragment.append(text.slice(lastIndex));
    }
    node.replaceWith(fragment);
  }
}
