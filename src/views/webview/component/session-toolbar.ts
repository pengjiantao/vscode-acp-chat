import {
  type ContextUsageData,
  updateContextUsageRing,
} from "../widget/context-usage";
import { Dropdown } from "../widget/dropdown";
import { SessionSettingsMenu } from "../widget/session-settings-menu";
import type { MessageHandler } from "../message-router";
import type {
  DropdownOption,
  ExtensionMessage,
  GenericConfigOption,
  SessionAttributeDescriptor,
  SessionMetadataState,
  SessionModelState,
  SessionToolbarElements,
} from "../types";
import type { WebviewContext } from "../context";
import { getRequiredElement } from "../widget/dom";

function cssEscapeAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

const CATEGORY_ICONS: Record<string, string> = {
  thought_level: "codicon-lightbulb",
};

/** Ideal cap for one attribute pill under a shared width budget. */
export const PILL_FIT_CAP_PX = 168;
/** Narrowest a pill may become and stay readable (icon + arrow + ~5 chars). */
export const MIN_READABLE_PILL_PX = 96;
/** Fallback width of the settings entry button (mirrors `.icon-button`). */
const SETTINGS_BTN_FALLBACK_WIDTH_PX = 24;
/** Default gap of `#left-options` / `#options-bar`. */
export const DEFAULT_BAR_GAP_PX = 4;

/**
 * Construct top-level property description title text for tooltips.
 * Format: "Name\nDescription" if description is present, otherwise "Name".
 */
function buildCustomTitle(
  name: string | null | undefined,
  description: string | null | undefined,
  fallbackName: string
): string {
  const displayName = name || fallbackName;
  const trimmedDesc = description ? description.trim() : "";
  return trimmedDesc ? `${displayName}\n${trimmedDesc}` : displayName;
}

/** Whether a generic config option is the agent's reasoning-effort control. */
export function isThoughtLevelOption(opt: GenericConfigOption): boolean {
  return opt.category === "thought_level" || opt.id === "thought_level";
}

/**
 * Icon shown for a generic config option. Shared by toolbar pills and the
 * settings menu so both render the same leading glyph.
 */
export function getConfigOptionIconClass(
  opt: GenericConfigOption
): string | undefined {
  if (isThoughtLevelOption(opt)) return "codicon-lightbulb";
  return opt.category ? CATEGORY_ICONS[opt.category] : undefined;
}

/**
 * Build the model picker options, including the `Starred` group when the
 * session has starred models. Shared by the inline dropdown and the
 * settings menu so their grouping never diverges.
 */
export function buildModelDropdownOptions(
  modelsMsg: SessionModelState,
  starredModels: Set<string>
): DropdownOption[] {
  const options: DropdownOption[] = [];
  const availableModels = modelsMsg.availableModels || [];

  const starred = availableModels.filter((model) =>
    starredModels.has(model.modelId)
  );

  if (starred.length > 0) {
    options.push({ id: "header-starred", name: "Starred", type: "header" });
    starred.forEach((model) => {
      options.push({
        id: model.modelId,
        name: model.name || model.modelId,
        description: model.description ?? null,
        isStarred: true,
        canStar: true,
      });
    });
    options.push({ id: "divider-1", name: "", type: "divider" });
    options.push({ id: "header-all", name: "All Models", type: "header" });
  }

  availableModels.forEach((model) => {
    options.push({
      id: model.modelId,
      name: model.name || model.modelId,
      description: model.description ?? null,
      isStarred: starredModels.has(model.modelId),
      canStar: true,
    });
  });

  return options;
}

/**
 * Decide how many leading attributes fit into `budget`.
 *
 * Prefix items keep their fitted width (natural width capped at
 * {@link PILL_FIT_CAP_PX}); the last one may shrink down to
 * {@link MIN_READABLE_PILL_PX}. Any leftover budget is then handed back from
 * the highest-priority pill down so long labels recover as much as possible.
 *
 * @returns per-item widths, or `null` when even the first item cannot fit.
 */
export function fitAttributePrefix(
  naturalWidths: number[],
  budget: number,
  gap: number = DEFAULT_BAR_GAP_PX
): number[] | null {
  const count = naturalWidths.length;
  if (count === 0) return [];

  let headCost = 0;
  for (let i = 0; i < count - 1; i++) {
    headCost += Math.min(naturalWidths[i], PILL_FIT_CAP_PX);
  }
  headCost += (count - 1) * gap;

  const remaining = budget - headCost;
  const lastMin = Math.min(naturalWidths[count - 1], MIN_READABLE_PILL_PX);
  if (remaining < lastMin) return null;

  const alloc: number[] = new Array(count);
  for (let i = 0; i < count - 1; i++) {
    alloc[i] = Math.min(naturalWidths[i], PILL_FIT_CAP_PX);
  }
  alloc[count - 1] = Math.min(
    Math.min(naturalWidths[count - 1], PILL_FIT_CAP_PX),
    remaining
  );

  let used = (count - 1) * gap;
  for (const width of alloc) used += width;
  let surplus = budget - used;
  for (let i = 0; i < count && surplus > 0; i++) {
    const delta = Math.min(surplus, naturalWidths[i] - alloc[i]);
    if (delta > 0) {
      alloc[i] += delta;
      surplus -= delta;
    }
  }

  return alloc;
}

function parseGap(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Owns the session option strip: mode/model pickers, generic ACP config
 * options, the overflow settings menu, and context usage.
 *
 * Renders from the SessionStore: metadata and context usage arrive as
 * committed store changes for the active session. The strip never wraps —
 * attributes that do not fit are collapsed behind the settings entry.
 */
export class SessionToolbarComponent implements MessageHandler {
  readonly elements: SessionToolbarElements;
  private modeDropdown?: Dropdown;
  private modelDropdown?: Dropdown;
  private configOptionDropdowns = new Map<string, Dropdown>();
  private metadata?: SessionMetadataState;

  private sessionSettingsMenu?: SessionSettingsMenu;
  private settingsTrigger?: HTMLElement;

  private descriptors: SessionAttributeDescriptor[] = [];
  private orderedGenericOptions: GenericConfigOption[] = [];
  private starredModels: string[] = [];
  private hasActiveModes = false;
  private hasActiveModels = false;

  private resizeObserver?: ResizeObserver;
  private relayoutFrame: number | null = null;
  private disposers: Array<() => void> = [];
  private disposed = false;

  constructor(
    private ctx: WebviewContext,
    options?: {
      elements?: SessionToolbarElements;
    }
  ) {
    // Resolve every handle independently: callers may pass a partial group
    // (e.g. the input panel only knows the four data handles) while the
    // layout handles still exist in the document.
    const base = options?.elements;
    this.elements = {
      modeDropdown:
        base?.modeDropdown ?? getRequiredElement(ctx.doc, "mode-dropdown"),
      modelDropdown:
        base?.modelDropdown ?? getRequiredElement(ctx.doc, "model-dropdown"),
      configOptionsContainer:
        base?.configOptionsContainer ??
        getRequiredElement(ctx.doc, "config-options-container"),
      contextUsageRing:
        base?.contextUsageRing ??
        getRequiredElement<HTMLDivElement>(ctx.doc, "context-usage-ring"),
      optionsBar: base?.optionsBar ?? ctx.doc.getElementById("options-bar"),
      leftOptions: base?.leftOptions ?? ctx.doc.getElementById("left-options"),
      rightOptions:
        base?.rightOptions ?? ctx.doc.getElementById("right-options"),
      attachImageBtn:
        base?.attachImageBtn ?? ctx.doc.getElementById("attach-image"),
      sessionSettingsDropdown:
        base?.sessionSettingsDropdown ??
        ctx.doc.getElementById("session-settings-dropdown"),
    };

    this.ensureSessionSettingsEntry();
    this.initDropdowns();
    this.initSessionSettingsMenu();

    const isActiveSession = (sessionId: string): boolean =>
      sessionId === ctx.sessionStore.getActiveSessionId();

    this.disposers.push(
      ctx.sessionStore.watchActive(() => {
        this.sessionSettingsMenu?.close();
        this.restoreFromSession();
      })
    );
    // A metadata message commits several fields. Render once after the whole
    // record is committed so each picker sees a consistent snapshot.
    this.disposers.push(
      ctx.sessionStore.watchSession((sessionId) => {
        if (isActiveSession(sessionId)) this.restoreMetadata();
      })
    );
    this.disposers.push(
      ctx.sessionStore.watch("contextUsage", (sessionId, usage) => {
        if (!isActiveSession(sessionId)) return;
        this.updateContextUsage(
          usage ?? { used: null, size: null, cost: null }
        );
      })
    );

    ctx.messageRouter.registerMany(["sessionClear", "chatCleared"], this);

    this.observeResize();
    this.relayout();
  }

  // -------------------------------------------------------------------
  // MessageHandler
  // -------------------------------------------------------------------

  handleMessage(msg: ExtensionMessage): void {
    if (this.disposed) return;
    if (msg.type !== "sessionClear" && msg.type !== "chatCleared") return;
    // Background clears must never interrupt the active session's menu.
    if (
      msg.sessionId &&
      msg.sessionId !== this.ctx.sessionStore.getActiveSessionId()
    ) {
      return;
    }
    this.sessionSettingsMenu?.close();
  }

  // -------------------------------------------------------------------
  // Store-driven rendering
  // -------------------------------------------------------------------

  /** Re-render the option strip from the active session's store record. */
  private restoreFromSession(): void {
    this.restoreMetadata();
    const session = this.ctx.sessionStore.getActiveSession();
    // Fresh sessions have no usage yet, which resets the ring.
    this.updateContextUsage(
      session?.contextUsage ?? { used: null, size: null, cost: null }
    );
  }

  private restoreMetadata(): void {
    const session = this.ctx.sessionStore.getActiveSession();
    this.updateMetadata({
      modes: session?.modes ?? null,
      models: session?.models ?? null,
      genericConfigOptions: session?.genericConfigOptions,
      starredModels: session?.starredModels,
    });
  }

  // -------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------

  updateMetadata(metadata: SessionMetadataState): void {
    const previous = this.metadata;
    this.metadata = metadata;
    let changed = !previous;

    if (!previous || previous.modes !== metadata.modes) {
      this.updateModes(metadata.modes);
      changed = true;
    }
    if (
      !previous ||
      previous.models !== metadata.models ||
      previous.starredModels !== metadata.starredModels
    ) {
      this.updateModels(metadata.models, metadata.starredModels ?? []);
      changed = true;
    }
    if (
      !previous ||
      previous.genericConfigOptions !== metadata.genericConfigOptions
    ) {
      this.renderGenericConfigOptions(metadata.genericConfigOptions ?? []);
      changed = true;
    }

    if (changed) {
      this.rebuildDescriptors();
      this.relayout();
    }
  }

  private updateModes(modes: SessionMetadataState["modes"]): void {
    const hasModes = Boolean(
      modes && modes.availableModes && modes.availableModes.length > 0
    );
    this.hasActiveModes = hasModes;

    if (hasModes && modes) {
      this.elements.modeDropdown.style.display = "flex";
      this.modeDropdown?.setCustomTitle(
        buildCustomTitle(modes.name, modes.description, "Mode")
      );
      this.modeDropdown?.setOptions(
        modes.availableModes.map((mode) => ({
          id: mode.id,
          name: mode.name || mode.id,
          description: mode.description ?? null,
        })),
        modes.currentModeId
      );
    } else {
      this.elements.modeDropdown.style.display = "none";
      this.resetPill(this.elements.modeDropdown);
      this.dropdownForKind("mode")?.close();
    }
  }

  private updateModels(
    models: SessionModelState | null,
    starredModels: string[]
  ): void {
    this.starredModels = starredModels;
    const hasModels = Boolean(models && models.availableModels.length > 0);
    this.hasActiveModels = hasModels;

    if (hasModels && models) {
      this.elements.modelDropdown.style.display = "flex";
      this.modelDropdown?.setCustomTitle(
        buildCustomTitle(models.name, models.description, "Model")
      );
      this.modelDropdown?.setOptions(
        buildModelDropdownOptions(models, new Set(starredModels)),
        models.currentModelId
      );
    } else {
      this.elements.modelDropdown.style.display = "none";
      this.resetPill(this.elements.modelDropdown);
      this.dropdownForKind("model")?.close();
    }
  }

  setModeValue(modeId: string): void {
    this.modeDropdown?.setValue(modeId);
    this.afterValueChanged();
  }

  setModelValue(modelId: string): void {
    this.modelDropdown?.setValue(modelId);
    this.afterValueChanged();
  }

  updateContextUsage(usage: ContextUsageData): void {
    updateContextUsageRing(this.elements.contextUsageRing, usage);
    this.relayout();
  }

  /** Release every subscription, observer and floating element. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelScheduledRelayout();
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.sessionSettingsMenu?.dispose();
    this.sessionSettingsMenu = undefined;
    this.modeDropdown?.dispose();
    this.modelDropdown?.dispose();
    this.configOptionDropdowns.forEach((dropdown) => dropdown.dispose());
    this.configOptionDropdowns.clear();
  }

  // -------------------------------------------------------------------
  // Layout engine
  // -------------------------------------------------------------------

  /**
   * Fit the attribute strip into the bar, collapsing the lowest-priority
   * pills behind the settings entry when necessary.
   *
   * Runs synchronously and in a single reflow: measuring and applying happen
   * inside the same JS task, so the browser never paints an intermediate
   * layout.
   */
  relayout(): void {
    this.cancelScheduledRelayout();
    if (this.disposed) return;

    const bar = this.elements.optionsBar;
    const left = this.elements.leftOptions;
    if (!bar || !left) {
      this.clearOverflowState();
      return;
    }

    const style = this.ctx.win.getComputedStyle?.(bar);
    const padding = style
      ? parseGap(style.paddingLeft, 0) + parseGap(style.paddingRight, 0)
      : 0;
    const barInnerWidth = (bar.clientWidth || 0) - padding;
    if (barInnerWidth <= 0) {
      // No layout engine (JSDOM) or a hidden panel: never collapse anything.
      this.clearOverflowState();
      return;
    }

    const gap = this.resolveGap(left);
    const rightFixedWidth = this.elements.rightOptions?.offsetWidth ?? 0;
    const attachBtnWidth = this.elements.attachImageBtn?.offsetWidth ?? 0;
    const legacyUsageWidth = this.legacyLeftUsageWidth();

    const barGapCost = rightFixedWidth > 0 ? gap : 0;
    const attachCost = attachBtnWidth > 0 ? attachBtnWidth + gap : 0;
    const legacyUsageCost = legacyUsageWidth > 0 ? legacyUsageWidth + gap : 0;
    const availableWidth = Math.max(
      0,
      Math.floor(
        barInnerWidth -
          rightFixedWidth -
          barGapCost -
          attachCost -
          legacyUsageCost
      ) - 1
    );

    const items = this.activePillItems();
    if (items.length === 0) {
      this.clearOverflowState();
      return;
    }

    // Measure once with the measuring class: hidden pills are forced back
    // into the flow so their natural widths are readable, and flex shrinkage
    // is disabled so `getBoundingClientRect` returns intrinsic widths.
    left.classList.add("toolbar-measuring");
    for (const item of items) item.element.style.maxWidth = "";
    const naturalWidths = items.map((item) =>
      Math.ceil(
        item.element.getBoundingClientRect().width ||
          item.element.offsetWidth ||
          0
      )
    );
    left.classList.remove("toolbar-measuring");

    if (naturalWidths.every((width) => width === 0)) {
      this.clearOverflowState();
      return;
    }

    const total = items.length;
    let visibleCount = total;
    let alloc: number[] | null = fitAttributePrefix(
      naturalWidths,
      availableWidth,
      gap
    );
    let showSettings = false;

    if (!alloc) {
      showSettings = true;
      const settingsWidth = this.settingsButtonWidth();
      const pillBudget = Math.max(0, availableWidth - settingsWidth - gap);
      visibleCount = 0;
      for (let count = total - 1; count >= 1; count--) {
        const candidate = fitAttributePrefix(
          naturalWidths.slice(0, count),
          pillBudget,
          gap
        );
        if (candidate) {
          visibleCount = count;
          alloc = candidate;
          break;
        }
      }
      if (!alloc) alloc = [];
    }

    items.forEach((item, index) => {
      if (index < visibleCount) {
        item.element.classList.remove("is-overflow-hidden");
        const width = alloc![index] ?? naturalWidths[index];
        item.element.style.maxWidth =
          width >= naturalWidths[index] ? "" : `${Math.floor(width)}px`;
      } else {
        item.element.classList.add("is-overflow-hidden");
        item.element.style.maxWidth = "";
        const dropdown = this.dropdownForDescriptor(item.descriptor);
        if (dropdown?.isOpen()) dropdown.close();
      }
    });

    this.updateSettingsVisibility(showSettings);
  }

  private activePillItems(): Array<{
    descriptor: SessionAttributeDescriptor;
    element: HTMLElement;
  }> {
    const items: Array<{
      descriptor: SessionAttributeDescriptor;
      element: HTMLElement;
    }> = [];
    for (const descriptor of this.descriptors) {
      const element = this.elementForDescriptor(descriptor);
      if (element) items.push({ descriptor, element });
    }
    return items;
  }

  private elementForDescriptor(
    descriptor: SessionAttributeDescriptor
  ): HTMLElement | null {
    if (descriptor.kind === "mode") return this.elements.modeDropdown;
    if (descriptor.kind === "model") return this.elements.modelDropdown;
    if (!descriptor.configId) return null;
    return this.elements.configOptionsContainer.querySelector<HTMLElement>(
      `[data-config-id="${cssEscapeAttr(descriptor.configId)}"]`
    );
  }

  private dropdownForDescriptor(
    descriptor: SessionAttributeDescriptor
  ): Dropdown | undefined {
    if (descriptor.kind === "mode") return this.modeDropdown;
    if (descriptor.kind === "model") return this.modelDropdown;
    return descriptor.configId
      ? this.configOptionDropdowns.get(descriptor.configId)
      : undefined;
  }

  private dropdownForKind(kind: "mode" | "model"): Dropdown | undefined {
    return kind === "mode" ? this.modeDropdown : this.modelDropdown;
  }

  private resolveGap(left: HTMLElement): number {
    const style = this.ctx.win.getComputedStyle?.(left);
    if (!style) return DEFAULT_BAR_GAP_PX;
    return parseGap(
      style.columnGap && style.columnGap !== "normal"
        ? style.columnGap
        : style.gap,
      DEFAULT_BAR_GAP_PX
    );
  }

  private legacyLeftUsageWidth(): number {
    const ring = this.elements.contextUsageRing;
    const left = this.elements.leftOptions;
    if (!ring || !left || ring.hidden) return 0;
    if (!left.contains(ring)) return 0;
    return ring.offsetWidth || 0;
  }

  /**
   * Width reserved for the settings entry. At measure time the entry is
   * hidden (`display: none`), so `offsetWidth` is normally 0 and the constant
   * mirroring `.icon-button`'s border-box width applies; the measurement is
   * only used when the entry is already visible from a previous layout.
   */
  private settingsButtonWidth(): number {
    const measured =
      this.settingsTrigger?.offsetWidth ||
      this.elements.sessionSettingsDropdown?.offsetWidth ||
      0;
    return measured > 0 ? measured : SETTINGS_BTN_FALLBACK_WIDTH_PX;
  }

  private resetPill(element: HTMLElement): void {
    element.classList.remove("is-overflow-hidden");
    element.style.maxWidth = "";
  }

  private clearOverflowState(): void {
    const left = this.elements.leftOptions;
    left?.classList.remove("toolbar-measuring");
    left
      ?.querySelectorAll<HTMLElement>(".custom-dropdown")
      .forEach((element) => {
        this.resetPill(element);
      });
    this.elements.configOptionsContainer
      .querySelectorAll<HTMLElement>(".custom-dropdown")
      .forEach((element) => this.resetPill(element));
    this.updateSettingsVisibility(false);
  }

  private updateSettingsVisibility(visible: boolean): void {
    const container = this.elements.sessionSettingsDropdown;
    if (!container) return;
    container.style.display = visible ? "flex" : "none";
    if (!visible) {
      this.sessionSettingsMenu?.close();
      return;
    }
    if (!this.sessionSettingsMenu) return;
    // Passing the model keeps an open menu in sync (it re-anchors itself).
    this.sessionSettingsMenu.setAttributes(this.descriptors);
  }

  private scheduleRelayout(): void {
    if (this.relayoutFrame !== null || this.disposed) return;
    const win = this.ctx.win;
    if (typeof win.requestAnimationFrame === "function") {
      this.relayoutFrame = win.requestAnimationFrame(() => {
        this.relayoutFrame = null;
        this.relayout();
      });
      return;
    }
    this.relayoutFrame = setTimeout(() => {
      this.relayoutFrame = null;
      this.relayout();
    }, 0) as unknown as number;
  }

  private cancelScheduledRelayout(): void {
    if (this.relayoutFrame === null) return;
    const win = this.ctx.win;
    if (typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(this.relayoutFrame);
    } else {
      clearTimeout(this.relayoutFrame);
    }
    this.relayoutFrame = null;
  }

  private observeResize(): void {
    const bar = this.elements.optionsBar;
    if (!bar) return;
    const win = this.ctx.win as unknown as {
      ResizeObserver?: typeof ResizeObserver;
    };
    const Observer = win.ResizeObserver;
    if (typeof Observer === "function") {
      this.resizeObserver = new Observer(() => this.scheduleRelayout());
      this.resizeObserver.observe(bar);
      return;
    }
    const onResize = (): void => this.scheduleRelayout();
    this.ctx.win.addEventListener("resize", onResize);
    this.disposers.push(() =>
      this.ctx.win.removeEventListener("resize", onResize)
    );
  }

  // -------------------------------------------------------------------
  // Attribute model
  // -------------------------------------------------------------------

  /**
   * Rebuild the shared attribute list in display priority order:
   * mode → model → thought level → remaining agent options (original order).
   */
  private rebuildDescriptors(): void {
    const descriptors: SessionAttributeDescriptor[] = [];
    const modes = this.metadata?.modes ?? null;
    const models = this.metadata?.models ?? null;

    if (this.hasActiveModes && modes) {
      const currentValue = this.modeDropdown?.getValue() ?? modes.currentModeId;
      const current = modes.availableModes.find(
        (mode) => mode.id === currentValue
      );
      descriptors.push({
        key: "mode",
        kind: "mode",
        label: modes.name || "Mode",
        iconClass: "codicon-sparkle",
        currentValue,
        currentLabel: current ? current.name || current.id : currentValue,
        options: modes.availableModes.map((mode) => ({
          id: mode.id,
          name: mode.name || mode.id,
          description: mode.description ?? null,
        })),
      });
    }

    if (this.hasActiveModels && models) {
      const currentValue =
        this.modelDropdown?.getValue() ?? models.currentModelId;
      const options = buildModelDropdownOptions(
        models,
        new Set(this.starredModels)
      );
      const current = options.find(
        (option) =>
          option.id === currentValue &&
          option.type !== "header" &&
          option.type !== "divider"
      );
      descriptors.push({
        key: "model",
        kind: "model",
        label: models.name || "Model",
        iconClass: "codicon-robot",
        currentValue,
        currentLabel: current ? current.name : currentValue,
        options,
      });
    }

    const thoughtLevels =
      this.orderedGenericOptions.filter(isThoughtLevelOption);
    const others = this.orderedGenericOptions.filter(
      (option) => !isThoughtLevelOption(option)
    );
    for (const option of [...thoughtLevels, ...others]) {
      descriptors.push(this.configDescriptor(option));
    }

    this.descriptors = descriptors;
  }

  private configDescriptor(
    option: GenericConfigOption
  ): SessionAttributeDescriptor {
    const dropdown = this.configOptionDropdowns.get(option.id);
    const currentValue = dropdown?.getValue() ?? option.currentValue;
    const current = option.options.find((item) => item.value === currentValue);
    return {
      key: `config:${option.id}`,
      kind: "config",
      configId: option.id,
      label: option.name || option.id,
      iconClass: getConfigOptionIconClass(option),
      currentValue,
      currentLabel: current ? current.name || current.value : currentValue,
      options: option.options.map((item) => ({
        id: item.value,
        name: item.name || item.value,
        description: item.description ?? null,
      })),
    };
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  /**
   * The host template (`chat.ts`) owns the production markup; this only builds
   * the same node for legacy fixtures that predate it. Both paths are covered
   * by `chat.test.ts` (host markup) and `session_toolbar_overflow.test.ts`
   * (fallback), so a structural change must update both.
   */
  private ensureSessionSettingsEntry(): void {
    const doc = this.ctx.doc;
    let container = this.elements.sessionSettingsDropdown ?? null;

    const left = this.elements.leftOptions;
    if (!container && left) {
      container = doc.createElement("div");
      container.id = "session-settings-dropdown";
      container.className = "session-settings-dropdown";
      container.style.display = "none";

      const button = doc.createElement("button");
      button.type = "button";
      button.id = "session-settings-btn";
      button.className = "icon-button session-settings-trigger";
      button.setAttribute("aria-label", "Session settings");
      button.setAttribute("acp-title", "Session settings");
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");

      const icon = doc.createElement("span");
      icon.className = "dropdown-icon codicon codicon-settings";
      button.appendChild(icon);
      container.appendChild(button);

      left.insertBefore(
        container,
        this.elements.configOptionsContainer.nextSibling
      );
    }

    if (container) this.elements.sessionSettingsDropdown = container;

    const trigger =
      container?.querySelector<HTMLElement>("button") ??
      doc.getElementById("session-settings-btn");
    if (trigger) this.settingsTrigger = trigger;
  }

  private initSessionSettingsMenu(): void {
    const container = this.elements.sessionSettingsDropdown;
    const trigger = this.settingsTrigger;
    if (!container || !trigger) return;

    this.sessionSettingsMenu = new SessionSettingsMenu(this.ctx, {
      trigger,
      triggerWrapper: container,
      onSelect: (attribute, optionId) =>
        this.handleMenuSelect(attribute, optionId),
      onStarToggle: (attribute, optionId, isStarred) =>
        this.handleMenuStarToggle(attribute, optionId, isStarred),
      onOpen: () => this.closeAllDropdowns(),
    });
  }

  private handleMenuSelect(
    attribute: SessionAttributeDescriptor,
    optionId: string
  ): void {
    if (attribute.kind === "mode") {
      this.modeDropdown?.setValue(optionId);
      this.postModeSelection(optionId);
    } else if (attribute.kind === "model") {
      this.modelDropdown?.setValue(optionId);
      this.postModelSelection(optionId);
    } else if (attribute.configId) {
      this.configOptionDropdowns.get(attribute.configId)?.setValue(optionId);
      this.postConfigSelection(attribute.configId, optionId);
    }
    this.afterValueChanged();
  }

  private handleMenuStarToggle(
    attribute: SessionAttributeDescriptor,
    optionId: string,
    isStarred: boolean
  ): void {
    if (attribute.kind !== "model") return;
    this.postStarToggle(optionId, isStarred);
  }

  /** Re-project the attribute model and re-fit the strip immediately. */
  private afterValueChanged(): void {
    this.rebuildDescriptors();
    this.relayout();
  }

  private closeAllDropdowns(): void {
    if (this.modeDropdown?.isOpen()) this.modeDropdown.close();
    if (this.modelDropdown?.isOpen()) this.modelDropdown.close();
    this.configOptionDropdowns.forEach((dropdown) => {
      if (dropdown.isOpen()) dropdown.close();
    });
  }

  private initDropdowns(): void {
    this.modeDropdown = new Dropdown(this.elements.modeDropdown, (id) => {
      this.postModeSelection(id);
      this.afterValueChanged();
    });
    this.modeDropdown.onOpen = () => this.sessionSettingsMenu?.close();

    this.modelDropdown = new Dropdown(
      this.elements.modelDropdown,
      (id) => {
        this.postModelSelection(id);
        this.afterValueChanged();
      },
      (id, isStarred) => this.postStarToggle(id, isStarred)
    );
    this.modelDropdown.onOpen = () => this.sessionSettingsMenu?.close();
  }

  private postModeSelection(modeId: string): void {
    const sessionCtx = this.ctx.getSessionContext?.();
    if (!sessionCtx) return;
    this.ctx.vscode.postMessage({
      type: "selectMode",
      modeId,
      sessionId: sessionCtx.sessionId,
      agentId: sessionCtx.agentId,
    });
  }

  private postModelSelection(modelId: string): void {
    const sessionCtx = this.ctx.getSessionContext?.();
    if (!sessionCtx) return;
    this.ctx.vscode.postMessage({
      type: "selectModel",
      modelId,
      sessionId: sessionCtx.sessionId,
      agentId: sessionCtx.agentId,
    });
  }

  private postConfigSelection(configId: string, value: string): void {
    const sessionCtx = this.ctx.getSessionContext?.();
    if (!sessionCtx) return;
    this.ctx.vscode.postMessage({
      type: "selectConfigOption",
      configId,
      value,
      sessionId: sessionCtx.sessionId,
      agentId: sessionCtx.agentId,
    });
  }

  private postStarToggle(modelId: string, isStarred: boolean): void {
    const sessionCtx = this.ctx.getSessionContext?.();
    if (!sessionCtx) return;
    this.ctx.vscode.postMessage({
      type: "toggleModelStar",
      modelId,
      isStarred,
      sessionId: sessionCtx.sessionId,
      agentId: sessionCtx.agentId,
    });
  }

  /**
   * Render generic config options in a stable priority order without
   * recreating existing dropdown nodes: thought levels first, then the
   * agent's original order, moving nodes instead of rebuilding them.
   */
  private renderGenericConfigOptions(options: GenericConfigOption[]): void {
    const container = this.elements.configOptionsContainer;
    const incomingIds = new Set(options.map((option) => option.id));

    for (const [id, dropdown] of Array.from(this.configOptionDropdowns)) {
      if (incomingIds.has(id)) continue;
      dropdown.dispose();
      const element = container.querySelector<HTMLElement>(
        `[data-config-id="${cssEscapeAttr(id)}"]`
      );
      if (element) {
        this.resetPill(element);
        element.remove();
      }
      this.configOptionDropdowns.delete(id);
    }

    const orderedOptions = [
      ...options.filter(isThoughtLevelOption),
      ...options.filter((option) => !isThoughtLevelOption(option)),
    ];
    this.orderedGenericOptions = orderedOptions;

    orderedOptions.forEach((option, index) => {
      const safeId = option.id.replace(/[^a-zA-Z0-9_-]/g, "_");
      let wrapper = container.querySelector<HTMLElement>(
        `[data-config-id="${cssEscapeAttr(option.id)}"]`
      );

      if (!wrapper) {
        wrapper = this.createGenericConfigOptionElement(option, safeId);
      }

      if (container.children[index] !== wrapper) {
        container.insertBefore(wrapper, container.children[index] ?? null);
      }

      const dropdown = this.ensureConfigOptionDropdown(option.id, wrapper);
      dropdown.setCustomTitle(
        buildCustomTitle(option.name, option.description, option.id)
      );
      dropdown.setOptions(
        option.options.map((item) => ({
          id: item.value,
          name: item.name || item.value,
          description: item.description ?? null,
        })),
        option.currentValue
      );
    });
  }

  private createGenericConfigOptionElement(
    option: GenericConfigOption,
    safeId: string
  ): HTMLElement {
    const { doc } = this.ctx;
    const wrapper = doc.createElement("div");
    wrapper.className = "custom-dropdown";
    wrapper.setAttribute("data-config-id", option.id);
    wrapper.id = `config-option-${safeId}`;
    wrapper.style.display = "flex";

    const trigger = doc.createElement("div");
    trigger.className = "dropdown-trigger";

    const iconClass = getConfigOptionIconClass(option);
    if (iconClass) {
      const icon = doc.createElement("span");
      icon.className = `dropdown-icon codicon ${iconClass}`;
      icon.setAttribute("aria-hidden", "true");
      trigger.appendChild(icon);
    }

    const label = doc.createElement("span");
    label.className = "selected-label";
    label.textContent = option.name || option.id;
    trigger.appendChild(label);

    const chevron = doc.createElement("span");
    chevron.className = "dropdown-chevron";
    const chevronIcon = doc.createElement("span");
    chevronIcon.className = "codicon codicon-chevron-down";
    chevron.appendChild(chevronIcon);
    trigger.appendChild(chevron);

    const popover = doc.createElement("div");
    popover.className = "dropdown-popover";

    wrapper.appendChild(trigger);
    wrapper.appendChild(popover);
    return wrapper;
  }

  private ensureConfigOptionDropdown(
    configId: string,
    wrapper: HTMLElement
  ): Dropdown {
    const existing = this.configOptionDropdowns.get(configId);
    if (existing) return existing;

    const dropdown = new Dropdown(wrapper, (value) => {
      this.postConfigSelection(configId, value);
      this.afterValueChanged();
    });
    dropdown.onOpen = () => this.sessionSettingsMenu?.close();
    this.configOptionDropdowns.set(configId, dropdown);
    return dropdown;
  }
}
