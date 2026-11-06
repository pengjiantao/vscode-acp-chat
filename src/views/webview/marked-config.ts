/**
 * Marked configuration with deferred syntax highlighting via highlight.js.
 *
 * The code renderer emits escaped plain code tagged with `data-acp-lang`.
 * Highlighting is applied afterwards by highlightCodeBlocks(), backed by a
 * content-keyed cache: a closed code block keeps its text stable across
 * repeated streaming re-parses, so each block is highlighted exactly once
 * and later renders replay the cached HTML instead of re-running hljs.
 */

import { marked, Marked } from "marked";
import hljs from "highlight.js";
import { escapeHtml } from "./html-utils";

// Bounded to keep memory flat across long sessions: each entry is one
// snippet's highlighted HTML (typically well under a few KB), and a chat
// transcript rarely holds more than a couple hundred distinct code blocks.
const HIGHLIGHT_CACHE_MAX = 200;
const highlightCache = new Map<string, string>();

function cacheHighlight(key: string, value: string): string {
  if (highlightCache.size >= HIGHLIGHT_CACHE_MAX) {
    // Map iterates in insertion order, so the first key is the
    // least-recently-set entry.
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, value);
  return value;
}

function highlightOnce(codeEl: HTMLElement): void {
  const text = codeEl.textContent ?? "";
  const lang = codeEl.dataset.acpLang || "";
  const validLanguage = lang && hljs.getLanguage(lang) ? lang : undefined;
  // \u0000 cannot occur in language ids, making it an unambiguous separator;
  // a stray NUL inside code text would only cause a benign wrong highlight.
  const key = `${validLanguage ?? ""}\u0000${text}`;
  let value = highlightCache.get(key);
  if (value === undefined) {
    try {
      value = validLanguage
        ? hljs.highlight(text, { language: validLanguage }).value
        : hljs.highlightAuto(text).value;
    } catch (err) {
      console.error("Highlight error:", err);
      value = escapeHtml(text);
    }
    cacheHighlight(key, value);
  } else {
    // Re-insert on hit so eviction is LRU rather than FIFO.
    highlightCache.delete(key);
    highlightCache.set(key, value);
  }
  if (codeEl.innerHTML !== value) {
    codeEl.innerHTML = value;
  }
}

/**
 * Apply syntax highlighting to fenced code blocks under root. Blocks whose
 * highlighted HTML is cached are left untouched, so a completed code block
 * is highlighted exactly once even across full re-parses during streaming.
 *
 * When `skipLast` is true (the trailing fence is still open mid-stream), the
 * last code block is not touched; it will be highlighted on the first render
 * after its closing fence arrives.
 */
export function highlightCodeBlocks(
  root: HTMLElement,
  opts: { skipLast?: boolean } = {}
): void {
  const codeEls = root.querySelectorAll<HTMLElement>("pre code");
  const count =
    opts.skipLast && codeEls.length > 0 ? codeEls.length - 1 : codeEls.length;
  for (let i = 0; i < count; i++) {
    highlightOnce(codeEls[i]);
  }
}

/**
 * Heuristic: true when the markdown text ends inside an unterminated fenced
 * code block (odd number of fence-openers scanning top to bottom).
 *
 * Deliberately not full CommonMark fence matching: it ignores fence length
 * and info strings, so nested or length-mismatched fences can miscount.
 * The failure mode is transient and benign — the last block is highlighted
 * one frame early/late — and state self-corrects at finalize().
 */
export function hasUnclosedFence(text: string): boolean {
  let open = false;
  for (const line of text.split("\n")) {
    if (/^\s{0,3}(```|~~~)/.test(line)) open = !open;
  }
  return open;
}

/**
 * Shared renderer overrides for assistant and user messages. Code blocks are
 * emitted plain here and highlighted by highlightCodeBlocks() after parsing.
 */
const sharedRenderer = {
  code({ text, lang }: { text: string; lang?: string }) {
    return `<div class="code-block-wrapper"><pre><code class="hljs" data-acp-lang="${escapeHtml(lang || "")}">${escapeHtml(text)}</code></pre><button class="code-copy-btn" acp-title="Copy code"><span class="codicon codicon-copy"></span></button></div>`;
  },
  link({
    href,
    title,
    text,
  }: {
    href: string;
    title?: string | null;
    text: string;
  }) {
    const trimmed = href.trim();
    if (/^(javascript|data|vbscript):/i.test(trimmed)) {
      return text;
    }
    const escapedHref = escapeHtml(href);
    const escapedTitle = title ? escapeHtml(title) : "";
    const tooltipText = escapeHtml(title ? title : href);
    const titleAttr = escapedTitle ? ` title="${escapedTitle}"` : "";
    return `<a href="${escapedHref}"${titleAttr} acp-title="${tooltipText}">${text}</a>`;
  },
  image({
    href,
    title,
    text,
  }: {
    href: string;
    title?: string | null;
    text: string;
  }) {
    // marked's default image renderer does not validate the protocol; reject
    // script URLs here just like the link renderer does.
    if (/^(javascript|vbscript):/i.test(href.trim())) {
      return escapeHtml(text);
    }
    const escapedHref = escapeHtml(href);
    const escapedAlt = escapeHtml(text);
    const escapedTitle = title ? escapeHtml(title) : "";
    const titleAttr = escapedTitle ? ` title="${escapedTitle}"` : "";
    return `<img src="${escapedHref}" alt="${escapedAlt}"${titleAttr}>`;
  },
};

// Merge renderer and options into the global marked instance.
// `breaks: true` converts single newlines to <br> (GitHub-flavored behavior).
// `gfm: true` enables GitHub Flavored Markdown extensions (tables, strikethrough, etc.).
marked.use({
  breaks: true,
  gfm: true,
  renderer: sharedRenderer,
});

/**
 * User-message Marked instance. Shares code/link/image rendering with the
 * assistant instance but escapes raw HTML: user text is untrusted input and
 * must never be able to inject elements. The assistant instance intentionally
 * keeps marked's default raw-HTML passthrough.
 */
export const userMarked = new Marked({
  breaks: true,
  gfm: true,
  renderer: {
    ...sharedRenderer,
    html({ text }: { text: string }) {
      return escapeHtml(text);
    },
  },
});

export { marked };
