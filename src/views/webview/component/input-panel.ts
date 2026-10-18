import type {
  InputPanelElements,
  Mention,
  ExtensionMessage,
  PromptHistoryEntry,
  PromptHistorySegment,
} from "../types";
import { MAX_PROMPT_HISTORY } from "../types";
import type { WebviewContext } from "../context";
import type { MessageHandler } from "../message-router";
import { ChipRendererComponent } from "./chip-renderer";
import { AutocompleteComponent } from "./autocomplete";
import { HistoryPopupComponent } from "./history-popup";
import { getRequiredElement } from "../widget/dom";

type PasteEventLike = {
  clipboardData?: {
    items: Array<{ type: string; getAsFile?: () => File | null }>;
    getData: (type: string) => string;
  };
  preventDefault: () => void;
};

/**
 * Owns the rich input surface, nearby controls, and autocomplete.
 *
 * Implements {@link MessageHandler} to self-register for `addMention` and
 * `promptHistory` messages, and requests the active agent's recorded
 * history on session switch so ArrowUp recall has data. Owns an
 * {@link AutocompleteComponent} which independently registers for
 * `fileSearchResults`.
 */
export class InputPanelComponent implements MessageHandler {
  readonly elements: InputPanelElements;
  readonly chipRenderer: ChipRendererComponent;
  readonly autocomplete: AutocompleteComponent;
  readonly historyPopup: HistoryPopupComponent;

  private isGenerating = false;
  private isLoading = false;
  private historyByAgent = new Map<string, PromptHistoryEntry[]>();

  constructor(
    private ctx: WebviewContext,
    options?: {
      elements?: InputPanelElements;
      chipRenderer?: ChipRendererComponent;
    }
  ) {
    this.chipRenderer = options?.chipRenderer ?? new ChipRendererComponent(ctx);

    this.elements = options?.elements ?? {
      inputEl: getRequiredElement(ctx.doc, "input"),
      commandAutocomplete: getRequiredElement(ctx.doc, "command-autocomplete"),
      historyPopup: getRequiredElement(ctx.doc, "history-popup"),
      attachImageBtn: getRequiredElement<HTMLButtonElement>(
        ctx.doc,
        "attach-image"
      ),
      imagePreviewPopover: getRequiredElement(ctx.doc, "image-preview-popover"),
      sendBtn: getRequiredElement<HTMLButtonElement>(ctx.doc, "send"),
      stopBtn: getRequiredElement<HTMLButtonElement>(ctx.doc, "stop"),
      toolbar: {
        modeDropdown: getRequiredElement(ctx.doc, "mode-dropdown"),
        modelDropdown: getRequiredElement(ctx.doc, "model-dropdown"),
        configOptionsContainer: getRequiredElement(
          ctx.doc,
          "config-options-container"
        ),
        contextUsageRing: getRequiredElement<HTMLDivElement>(
          ctx.doc,
          "context-usage-ring"
        ),
      },
    };

    this.autocomplete = new AutocompleteComponent(
      ctx,
      {
        inputEl: this.elements.inputEl,
        commandAutocomplete: this.elements.commandAutocomplete,
      },
      (result) => this.handleAutocompleteSelection(result)
    );

    this.historyPopup = new HistoryPopupComponent(
      this.elements.historyPopup,
      (entry) => this.fillFromEntry(entry)
    );

    // Register for addMention and promptHistory messages.
    ctx.messageRouter.register("addMention", this);
    ctx.messageRouter.register("promptHistory", this);

    // Session-scoped UI state is derived from the SessionStore: restore the
    // incoming session's state on active-session switch, and follow the
    // active session's flags and commands live.
    const isActiveSession = (sessionId: string): boolean =>
      sessionId === ctx.sessionStore.getActiveSessionId();

    ctx.sessionStore.watchActive((sessionId) => {
      const next = sessionId ? ctx.sessionStore.get(sessionId) : undefined;
      if (next) {
        this.setPlaceholder(next.agentName || next.agentId);
        this.restoreInputState(next.inputState);
        this.setGenerating(next.isGenerating);
        this.setLoading(next.isLoading ?? false);
        this.setAvailableCommands(next.commands ?? []);
        // History is recorded per agent on the host: request the incoming
        // session's agent set so ArrowUp recall has data.
        this.ctx.vscode.postMessage({
          type: "getPromptHistory",
          agentId: next.agentId,
        });
      } else {
        this.restoreInputState();
        this.setGenerating(false);
        this.setLoading(false);
        this.setAvailableCommands([]);
      }
      this.adjustHeight();
    });

    ctx.sessionStore.watch("isGenerating", (sessionId, isGenerating) => {
      if (!isActiveSession(sessionId)) return;
      const was = this.isGenerating;
      this.setGenerating(isGenerating);
      if (was && !isGenerating) this.focus();
    });
    ctx.sessionStore.watch("isLoading", (sessionId, isLoading) => {
      if (!isActiveSession(sessionId)) return;
      this.setLoading(isLoading ?? false);
    });
    ctx.sessionStore.watch("commands", (sessionId, commands) => {
      if (!isActiveSession(sessionId)) return;
      this.setAvailableCommands(commands);
    });

    this.setupEventListeners();
    this.restoreState();
  }

  // -------------------------------------------------------------------
  // MessageHandler
  // -------------------------------------------------------------------

  handleMessage(msg: ExtensionMessage): boolean | void {
    if (msg.type === "addMention" && msg.mention) {
      this.insertMentionChip(msg.mention);
      return;
    }
    if (msg.type === "promptHistory") {
      if (msg.agentId && Array.isArray(msg.entries)) {
        this.setHistory(msg.agentId, msg.entries);
      }
      return;
    }
  }

  // -------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------

  /** Set the available commands (forwarded to autocomplete). */
  setAvailableCommands(commands: import("../types").AvailableCommand[]): void {
    this.autocomplete.setAvailableCommands(commands);
  }

  updateInputState(): void {
    const text = this.elements.inputEl.textContent?.trim() || "";
    const hasMentions =
      this.elements.inputEl.querySelectorAll(".mention-chip").length > 0;
    const hasSession = Boolean(this.ctx.getSessionContext?.());

    let hoveredImageChip = this.chipRenderer.getHoveredImageChip();
    if (hoveredImageChip && !this.elements.inputEl.contains(hoveredImageChip)) {
      hoveredImageChip = null;
      this.chipRenderer.clearHoveredImageChip();
      this.chipRenderer.hideImagePreview();
    }

    // Preserve the CSS :empty placeholder behavior
    if (!text && !hasMentions && this.elements.inputEl.innerHTML !== "") {
      this.elements.inputEl.innerHTML = "";
    }

    this.elements.sendBtn.disabled =
      (!text && !hasMentions) ||
      this.isGenerating ||
      this.isLoading ||
      !hasSession;
  }

  setPlaceholder(agentName: string): void {
    const placeholder = `Ask ${agentName.toLowerCase()}... (type / for commands, @ for files)`;
    this.elements.inputEl.setAttribute("data-placeholder", placeholder);
  }

  adjustHeight(): void {
    const { inputEl } = this.elements;
    const scrollTop = inputEl.scrollTop;
    inputEl.style.height = "auto";
    const maxHeight = (this.ctx.win?.innerHeight ?? window.innerHeight) / 3;
    const scrollHeight = inputEl.scrollHeight;
    const newHeight = Math.max(52, Math.min(scrollHeight, maxHeight));
    inputEl.style.height = newHeight + "px";
    inputEl.style.overflowY =
      scrollHeight > maxHeight - 1 ? "overlay" : "hidden";
    inputEl.scrollTop = scrollTop;
  }

  saveInputState(): { html: string } {
    return { html: this.elements.inputEl.innerHTML };
  }

  restoreInputState(state?: { html: string }): void {
    this.elements.inputEl.innerHTML = state?.html || "";
    this.historyPopup.hide();
    this.adjustHeight();
    this.updateInputState();
  }

  handlePaste(event: PasteEventLike, onImage: (file: File) => void): boolean {
    const items = event.clipboardData?.items;
    if (items) {
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          event.preventDefault();
          const blob = item.getAsFile?.();
          if (blob) onImage(blob);
          return false;
        }
      }
    }

    event.preventDefault();
    const plainText = event.clipboardData?.getData("text/plain") ?? "";
    const selection = this.ctx.win?.getSelection();
    if (!selection || selection.rangeCount === 0) return false;

    const range = selection.getRangeAt(0);
    range.deleteContents();
    const textNode = this.ctx.doc.createTextNode(plainText);
    range.insertNode(textNode);
    range.setStart(textNode, textNode.length);
    range.setEnd(textNode, textNode.length);
    selection.removeAllRanges();
    selection.addRange(range);
    this.adjustHeight();
    return true;
  }

  handleImageAttachment(
    file: File,
    onMentionReady: (mention: Mention) => void
  ): void {
    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = event.target?.result as string;
      onMentionReady({
        name: file.name,
        type: "image",
        dataUrl: base64,
      });
    };
    reader.readAsDataURL(file);
  }

  setLoading(isLoading: boolean): void {
    this.isLoading = isLoading;
    this.updateInputState();
  }

  getIsLoading(): boolean {
    return this.isLoading;
  }

  setGenerating(isGenerating: boolean): void {
    this.isGenerating = isGenerating;
    this.elements.sendBtn.style.display = isGenerating ? "none" : "flex";
    this.elements.stopBtn.style.display = isGenerating ? "flex" : "none";
    this.updateInputState();
  }

  getIsGenerating(): boolean {
    return this.isGenerating;
  }

  send(): void {
    if (this.isGenerating || this.isLoading) return;

    const segments = this.collectSegments();
    const msg = segmentsToMessage(segments);
    if (!msg) return;

    const sessionCtx = this.ctx.getSessionContext?.();
    if (!sessionCtx) return;

    const history: PromptHistoryEntry = { ts: Date.now(), segments };
    this.ctx.vscode.postMessage({
      type: "sendMessage",
      text: msg.text,
      images: msg.images,
      mentions: msg.mentions,
      sessionId: sessionCtx.sessionId,
      agentId: sessionCtx.agentId,
      history,
    });

    const list = [
      ...(this.historyByAgent.get(sessionCtx.agentId) ?? []),
      history,
    ].slice(-MAX_PROMPT_HISTORY);
    this.historyByAgent.set(sessionCtx.agentId, list);

    this.clearInput();
    this.updateInputState();

    this.ctx.eventBus.emit("messageSent", {
      text: msg.text,
      images: msg.images,
      mentions: msg.mentions,
    });
  }

  clearInput(): void {
    this.elements.inputEl.innerHTML = "";
    this.adjustHeight();
    this.focus();
    this.autocomplete.hide();
    this.historyPopup.hide();
    // Hide image preview
    const popover = this.ctx.doc.getElementById("image-preview-popover");
    if (popover) popover.style.display = "none";
    this.saveState();
  }

  setTextAndFocus(text: string): void {
    this.elements.inputEl.textContent = text;
    this.adjustHeight();
    this.focus();

    const range = this.ctx.doc.createRange();
    const selection = this.ctx.win?.getSelection();
    range.selectNodeContents(this.elements.inputEl);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  focus(): void {
    this.elements.inputEl.focus();
  }

  /**
   * Insert a mention chip at the current cursor position (or autocomplete
   * trigger position if autocomplete is active).
   */
  insertMentionChip(mention: Mention): void {
    const chip = this.chipRenderer.renderMentionChip(mention, false);
    if (!this.insertChipElement(chip)) return;

    this.adjustHeight();
    this.updateInputState();
  }

  /**
   * Insert a command chip at the current cursor position.
   */
  insertCommandChip(command: string, description?: string): void {
    const chip = this.chipRenderer.renderCommandChip(
      command,
      description,
      false
    );
    if (!this.insertChipElement(chip)) return;

    this.updateInputState();
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  /**
   * Walk the top-level nodes of the input and record them as an ordered
   * segment sequence — the faithful shape used both for the send payload
   * (via {@link segmentsToMessage}) and for history recall.
   */
  private collectSegments(): PromptHistorySegment[] {
    const inputEl = this.elements.inputEl;
    const segments: PromptHistorySegment[] = [];

    const appendText = (text: string) => {
      const last = segments[segments.length - 1];
      if (last && last.kind === "text") {
        last.text += text;
      } else {
        segments.push({ kind: "text", text });
      }
    };

    inputEl.childNodes.forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        appendText(node.textContent ?? "");
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as HTMLElement;
        if (el.classList.contains("mention-chip")) {
          segments.push({
            kind: "mention",
            mention: this.parseMentionFromChip(el),
          });
        } else if (el.classList.contains("command-chip")) {
          segments.push({
            kind: "command",
            command: el.dataset.command || "",
            description: el.getAttribute("acp-title") || undefined,
          });
        } else if (el.tagName === "BR") {
          appendText("\n");
        } else {
          appendText(el.textContent ?? "");
        }
      }
    });

    return segments;
  }

  /**
   * Rebuild the input content from a recorded entry: text nodes with `<br>`
   * line breaks, mention/command chips re-rendered through the chip renderer
   * so their interactivity and data attributes are fully restored. Caret is
   * placed at the end.
   */
  private fillFromEntry(entry: PromptHistoryEntry): void {
    const { doc, win } = this.ctx;
    const inputEl = this.elements.inputEl;
    inputEl.innerHTML = "";

    const fragment = doc.createDocumentFragment();
    let textBuffer = "";
    const flushText = () => {
      const parts = textBuffer.split("\n");
      parts.forEach((part, i) => {
        if (i > 0) fragment.appendChild(doc.createElement("br"));
        if (part) fragment.appendChild(doc.createTextNode(part));
      });
      textBuffer = "";
    };

    for (const segment of entry.segments) {
      if (segment.kind === "text") {
        textBuffer += segment.text;
      } else {
        flushText();
        const chip =
          segment.kind === "mention"
            ? this.chipRenderer.renderMentionChip(segment.mention, false)
            : this.chipRenderer.renderCommandChip(
                segment.command,
                segment.description,
                false
              );
        // Mirror insertChipElement: a trailing space keeps neighbouring text
        // apart and gives the caret a landing spot after the chip.
        fragment.appendChild(chip);
        fragment.appendChild(doc.createTextNode(" "));
      }
    }
    flushText();
    inputEl.appendChild(fragment);

    this.autocomplete.hide();
    this.historyPopup.hide();
    this.adjustHeight();
    this.focus();

    // Focus before positioning the caret: focusing an unfocused input can
    // reset the selection to the start.
    const selection = win.getSelection();
    if (selection) {
      const range = doc.createRange();
      range.selectNodeContents(inputEl);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    this.updateInputState();
    this.saveState();
  }

  /**
   * Merge or replace the recorded entries for one agent (host response to
   * `getPromptHistory`). Merging preserves any locally queued/sent entries
   * that were dispatched while the host read was in flight, without duplicating
   * entries whose timestamps were clamped or monotonically adjusted by the host.
   */
  private setHistory(agentId: string, entries: PromptHistoryEntry[]): void {
    const existing = this.historyByAgent.get(agentId) ?? [];
    if (existing.length === 0) {
      this.historyByAgent.set(agentId, entries);
      return;
    }
    const merged = [...entries];
    const minTs =
      entries.length >= MAX_PROMPT_HISTORY ? entries[0].ts : -Infinity;
    const mergedKeys = merged.map((entry) => computeSegmentKey(entry.segments));
    const matched = new Set<number>();

    for (const item of existing) {
      if (item.ts < minTs) continue;
      const itemKey = computeSegmentKey(item.segments);

      // 1. Try exact match (same ts and segments)
      const exactIndex = merged.findIndex(
        (entry, index) =>
          !matched.has(index) &&
          entry.ts === item.ts &&
          mergedKeys[index] === itemKey
      );
      if (exactIndex !== -1) {
        matched.add(exactIndex);
        continue;
      }

      // 2. Fall back to unconsumed counterpart with identical segments whose
      // timestamp is >= item.ts (host monotonically clamped/adjusted the ts).
      // Entries with ts < item.ts are older historical prompts and must not swallow this one.
      let fallbackIndex = -1;
      let minDiff = Infinity;
      for (let i = 0; i < merged.length; i++) {
        if (
          !matched.has(i) &&
          mergedKeys[i] === itemKey &&
          merged[i].ts >= item.ts
        ) {
          const diff = merged[i].ts - item.ts;
          if (diff < minDiff) {
            minDiff = diff;
            fallbackIndex = i;
          }
        }
      }
      if (fallbackIndex !== -1) {
        matched.add(fallbackIndex);
        continue;
      }

      // 3. New locally sent entry that host has not returned yet
      merged.push(item);
    }
    merged.sort((a, b) => a.ts - b.ts);
    this.historyByAgent.set(agentId, merged.slice(-MAX_PROMPT_HISTORY));
  }

  /** Recorded entries for the active session's agent, oldest first. */
  private getHistoryForActiveAgent(): PromptHistoryEntry[] {
    const agentId = this.ctx.getSessionContext?.()?.agentId;
    return (agentId && this.historyByAgent.get(agentId)) || [];
  }

  /**
   * Whether the caret sits on the first visual line of the input (or the
   * input is empty) — the condition for ArrowUp to open history recall.
   */
  private isCaretOnFirstLine(): boolean {
    const { doc, win } = this.ctx;
    const inputEl = this.elements.inputEl;
    const hasContent =
      (inputEl.textContent && inputEl.textContent.length > 0) ||
      inputEl.querySelector(".mention-chip, .command-chip");
    if (!hasContent) return true;

    const selection = win.getSelection();
    if (!selection || selection.rangeCount === 0) return true;
    const caretRange = selection.getRangeAt(0);
    if (!caretRange.collapsed) return false;

    // Compare the caret box against the first-line box; both are collapsed
    // ranges so they share the same measurement quirks. When a box is
    // unavailable (e.g. caret right after a <br>, or a host without layout
    // measurement like JSDOM) err on the side of allowing recall — opening
    // the popup never destroys the input content.
    if (typeof caretRange.getClientRects !== "function") return true;
    const firstLineRange = doc.createRange();
    firstLineRange.selectNodeContents(inputEl);
    firstLineRange.collapse(true);
    if (typeof firstLineRange.getClientRects !== "function") return true;
    const caretRect = caretRange.getClientRects()[0];
    const firstRect = firstLineRange.getClientRects()[0];
    if (!caretRect || !firstRect) return true;
    return caretRect.top - firstRect.top < firstRect.height * 0.75;
  }

  private parseMentionFromChip(el: HTMLElement): Mention {
    return {
      name: el.dataset.name || "",
      path: el.dataset.path,
      type: el.dataset.type as Mention["type"],
      content: el.dataset.content,
      dataUrl: el.dataset.dataUrl,
      range: el.dataset.range
        ? {
            startLine: parseInt(el.dataset.range.split("-")[0], 10),
            endLine: parseInt(el.dataset.range.split("-")[1], 10),
          }
        : undefined,
    };
  }

  private restoreState(): void {
    const previousState = this.ctx.stateService.restore();
    if (!previousState?.inputValue) return;

    this.elements.inputEl.innerHTML = previousState.inputValue;
    const chips = Array.from(
      this.elements.inputEl.querySelectorAll(".mention-chip")
    );
    chips.forEach((chip) => {
      const c = chip as HTMLElement;
      const mention = this.parseMentionFromChip(c);
      const newChip = this.chipRenderer.renderMentionChip(mention, false);
      c.replaceWith(newChip);
    });
  }

  private saveState(): void {
    this.ctx.stateService.update(
      "inputValue",
      this.elements.inputEl.innerHTML || ""
    );
  }

  private handleAutocompleteSelection(result: string | Mention): void {
    if (typeof result === "string") {
      this.insertCommandChip(result);
    } else {
      this.insertMentionChip(result);
    }
    this.saveState();
    this.updateInputState();
  }

  private setupEventListeners(): void {
    const { sendBtn, stopBtn, inputEl } = this.elements;

    sendBtn.addEventListener("click", () => this.send());
    stopBtn.addEventListener("click", () => {
      const sessionCtx = this.ctx.getSessionContext?.();
      if (!sessionCtx) return;
      this.ctx.vscode.postMessage({
        type: "stop",
        sessionId: sessionCtx.sessionId,
        agentId: sessionCtx.agentId,
      });
    });

    inputEl.addEventListener("keydown", (e) => {
      // Let autocomplete handle keys first
      if (this.autocomplete.handleKeyDown(e)) {
        // If Enter/Tab was pressed with a selection, insert the chip
        if (
          (e.key === "Tab" || e.key === "Enter") &&
          this.autocomplete.isActive()
        ) {
          const result = this.autocomplete.selectCurrent();
          if (result) {
            this.handleAutocompleteSelection(result);
          }
        }
        return;
      }

      // Then the history popup, which owns Enter/Escape while visible so a
      // recall cannot accidentally send or clear the input.
      if (this.historyPopup.handleKeyDown(e)) {
        return;
      }

      // ArrowUp opens history recall when the caret is at the top of the
      // input; it moves the caret normally otherwise.
      if (
        e.key === "ArrowUp" &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.isComposing
      ) {
        const entries = this.getHistoryForActiveAgent();
        if (entries.length > 0 && this.isCaretOnFirstLine()) {
          e.preventDefault();
          this.autocomplete.hide();
          this.historyPopup.show(entries);
        }
        return;
      }

      if (
        e.key === "Enter" &&
        !e.shiftKey &&
        !this.getIsGenerating() &&
        !this.getIsLoading()
      ) {
        e.preventDefault();
        this.send();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.clearInput();
        this.autocomplete.hide();
        this.updateInputState();
      }
    });

    inputEl.addEventListener("input", () => {
      this.adjustHeight();
      this.autocomplete.update();
      this.historyPopup.hide();
      this.saveState();
      this.updateInputState();
    });

    inputEl.addEventListener("paste", (e) => {
      const insertedText = this.handlePaste(
        e as unknown as Parameters<typeof this.handlePaste>[0],
        (file) =>
          this.handleImageAttachment(file, (mention) =>
            this.insertMentionChip(mention)
          )
      );
      if (!insertedText) return;
      this.autocomplete.update();
      this.historyPopup.hide();
      this.saveState();
      this.updateInputState();
    });

    this.setupAttachImageButton();
  }

  private setupAttachImageButton(): void {
    this.elements.attachImageBtn.addEventListener("click", () => {
      const input = this.ctx.doc.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.multiple = true;
      input.onchange = () => {
        if (input.files) {
          Array.from(input.files).forEach((file) => {
            this.handleImageAttachment(file, (mention) =>
              this.insertMentionChip(mention)
            );
          });
        }
      };
      input.click();
    });
  }

  private getNodeAtOffset(
    parent: Node,
    offset: number
  ): { node: Node; offset: number } {
    const walker = this.ctx.doc.createTreeWalker(parent, NodeFilter.SHOW_TEXT);
    let currentOffset = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const length = node.textContent?.length || 0;
      if (currentOffset + length >= offset) {
        return { node, offset: offset - currentOffset };
      }
      currentOffset += length;
    }
    return { node: parent, offset: 0 };
  }

  private insertChipElement(chip: HTMLElement): boolean {
    const { win, doc } = this.ctx;
    const replacementTriggerPos =
      this.autocomplete.consumeReplacementTriggerPos();
    const selection = win.getSelection();
    if (!selection) return false;

    const range = this.getChipInsertionRange(selection, replacementTriggerPos);
    range.insertNode(chip);

    const space = doc.createTextNode(" ");
    range.setStartAfter(chip);
    range.insertNode(space);

    const selectionAfter = win.getSelection();
    if (selectionAfter) {
      const newRange = doc.createRange();
      newRange.setStart(space, space.length);
      newRange.collapse(true);
      if (typeof selectionAfter.removeAllRanges === "function") {
        selectionAfter.removeAllRanges();
        selectionAfter.addRange(newRange);
      } else if (typeof selectionAfter.collapseToEnd === "function") {
        selectionAfter.collapseToEnd();
      }
    }

    this.elements.inputEl.focus();
    return true;
  }

  private getChipInsertionRange(
    selection: Selection,
    replacementTriggerPos: number
  ): Range {
    const { win, doc } = this.ctx;
    const autocompleteTriggerPos =
      replacementTriggerPos >= 0
        ? replacementTriggerPos
        : this.autocomplete.isActive()
          ? this.autocomplete.getTriggerPos()
          : -1;

    if (autocompleteTriggerPos >= 0 && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      this.deleteAutocompleteQuery(range, autocompleteTriggerPos);
      return range;
    }

    this.elements.inputEl.focus();
    const currentSelection = win.getSelection();
    if (!currentSelection || currentSelection.rangeCount === 0) {
      const range = doc.createRange();
      range.selectNodeContents(this.elements.inputEl);
      range.collapse(false);
      return range;
    }

    return currentSelection.getRangeAt(0);
  }

  private deleteAutocompleteQuery(range: Range, triggerPos: number): void {
    const { win } = this.ctx;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const startNode = range.startContainer instanceof (win as any).Node;
    if (startNode) {
      const { node, offset } = this.getNodeAtOffset(
        this.elements.inputEl,
        triggerPos
      );
      range.setStart(node, offset);
    } else {
      range.setStart(range.startContainer, triggerPos);
    }
    range.deleteContents();
  }
}

/** Structured send payload derived from the input DOM. */
interface CollectedMessage {
  text: string;
  images: string[];
  mentions: Mention[];
}

/**
 * Derive the send payload from input segments. Mentions get `__MENTION_N__`
 * placeholders in the text in encounter order; image chips also feed the
 * separate `images` array; command chips are inlined as their command string.
 */
function segmentsToMessage(
  segments: PromptHistorySegment[]
): CollectedMessage | null {
  const mentions: Mention[] = [];
  const images: string[] = [];
  let text = "";

  for (const segment of segments) {
    if (segment.kind === "text") {
      text += segment.text;
    } else if (segment.kind === "mention") {
      const mention = segment.mention;
      if (mention.type === "image" && mention.dataUrl) {
        images.push(mention.dataUrl);
      }
      text += `__MENTION_${mentions.length}__`;
      mentions.push(mention);
    } else {
      text += segment.command;
    }
  }

  text = text.trim();
  if (!text && images.length === 0) return null;

  return { text, images, mentions };
}

/**
 * Compute a compact comparison key for an entry's segments.
 * Truncates multi-MB image dataUrls to metadata so that string comparison
 * is fast and does not repeatedly serialize or allocate large strings.
 */
function computeSegmentKey(segments: PromptHistorySegment[]): string {
  return JSON.stringify(segments, (key, value) => {
    if (key === "dataUrl" && typeof value === "string" && value.length > 256) {
      return `${value.length}:${value.slice(0, 64)}:${value.slice(-64)}`;
    }
    return value;
  });
}
