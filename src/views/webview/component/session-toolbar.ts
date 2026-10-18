import {
  type ContextUsageData,
  updateContextUsageRing,
} from "../widget/context-usage";
import { Dropdown } from "../widget/dropdown";
import type {
  DropdownOption,
  GenericConfigOption,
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

/**
 * Owns the session option strip: mode/model pickers, generic ACP config
 * options, and context usage.
 *
 * Renders from the SessionStore: metadata and context usage arrive as
 * committed store changes for the active session.
 */
export class SessionToolbarComponent {
  readonly elements: SessionToolbarElements;
  private modeDropdown?: Dropdown;
  private modelDropdown?: Dropdown;
  private configOptionDropdowns = new Map<string, Dropdown>();
  private metadata?: SessionMetadataState;

  constructor(
    private ctx: WebviewContext,
    options?: {
      elements?: SessionToolbarElements;
    }
  ) {
    this.elements = options?.elements ?? {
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
    };

    this.initDropdowns();

    const isActiveSession = (sessionId: string): boolean =>
      sessionId === ctx.sessionStore.getActiveSessionId();

    ctx.sessionStore.watchActive(() => this.restoreFromSession());
    // A metadata message commits several fields. Render once after the whole
    // record is committed so each picker sees a consistent snapshot.
    ctx.sessionStore.watchSession((sessionId) => {
      if (isActiveSession(sessionId)) this.restoreMetadata();
    });
    ctx.sessionStore.watch("contextUsage", (sessionId, usage) => {
      if (!isActiveSession(sessionId)) return;
      this.updateContextUsage(usage ?? { used: null, size: null, cost: null });
    });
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
    if (!previous || previous.modes !== metadata.modes) {
      this.updateModes(metadata.modes);
    }
    if (
      !previous ||
      previous.models !== metadata.models ||
      previous.starredModels !== metadata.starredModels
    ) {
      this.updateModels(metadata.models, metadata.starredModels ?? []);
    }
    if (
      !previous ||
      previous.genericConfigOptions !== metadata.genericConfigOptions
    ) {
      this.renderGenericConfigOptions(metadata.genericConfigOptions ?? []);
    }
  }

  private updateModes(modes: SessionMetadataState["modes"]): void {
    const hasModes =
      modes && modes.availableModes && modes.availableModes.length > 0;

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
    }
  }

  private updateModels(
    models: SessionModelState | null,
    starredModels: string[]
  ): void {
    if (models && models.availableModels.length > 0) {
      this.elements.modelDropdown.style.display = "flex";
      this.modelDropdown?.setCustomTitle(
        buildCustomTitle(models.name, models.description, "Model")
      );
      this.updateModelDropdown(models, new Set(starredModels));
    } else {
      this.elements.modelDropdown.style.display = "none";
    }
  }

  setModeValue(modeId: string): void {
    this.modeDropdown?.setValue(modeId);
  }

  setModelValue(modelId: string): void {
    this.modelDropdown?.setValue(modelId);
  }

  updateContextUsage(usage: ContextUsageData): void {
    updateContextUsageRing(this.elements.contextUsageRing, usage);
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private initDropdowns(): void {
    this.modeDropdown = new Dropdown(this.elements.modeDropdown, (id) => {
      const sessionCtx = this.ctx.getSessionContext?.();
      if (!sessionCtx) return;
      this.ctx.vscode.postMessage({
        type: "selectMode",
        modeId: id,
        sessionId: sessionCtx.sessionId,
        agentId: sessionCtx.agentId,
      });
    });

    this.modelDropdown = new Dropdown(
      this.elements.modelDropdown,
      (id) => {
        const sessionCtx = this.ctx.getSessionContext?.();
        if (!sessionCtx) return;
        this.ctx.vscode.postMessage({
          type: "selectModel",
          modelId: id,
          sessionId: sessionCtx.sessionId,
          agentId: sessionCtx.agentId,
        });
      },
      (id, isStarred) => {
        const sessionCtx = this.ctx.getSessionContext?.();
        if (!sessionCtx) return;
        this.ctx.vscode.postMessage({
          type: "toggleModelStar",
          modelId: id,
          isStarred,
          sessionId: sessionCtx.sessionId,
          agentId: sessionCtx.agentId,
        });
      }
    );
  }

  private updateModelDropdown(
    modelsMsg: SessionModelState,
    starredModels: Set<string>
  ): void {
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

    this.modelDropdown?.setOptions(options, modelsMsg.currentModelId);
  }

  private renderGenericConfigOptions(options: GenericConfigOption[]): void {
    const container = this.elements.configOptionsContainer;
    const incomingIds = new Set(options.map((option) => option.id));

    for (const id of this.configOptionDropdowns.keys()) {
      if (!incomingIds.has(id)) {
        this.configOptionDropdowns.get(id)?.dispose();
        const element = container.querySelector<HTMLElement>(
          `[data-config-id="${cssEscapeAttr(id)}"]`
        );
        if (element) element.remove();
        this.configOptionDropdowns.delete(id);
      }
    }

    for (const option of options) {
      const safeId = option.id.replace(/[^a-zA-Z0-9_-]/g, "_");
      let wrapper = container.querySelector<HTMLElement>(
        `[data-config-id="${cssEscapeAttr(option.id)}"]`
      );

      if (!wrapper) {
        wrapper = this.createGenericConfigOptionElement(option, safeId);
        container.appendChild(wrapper);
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
    }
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

    const iconClass = option.category
      ? CATEGORY_ICONS[option.category]
      : undefined;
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
      const sessionCtx = this.ctx.getSessionContext?.();
      if (!sessionCtx) return;
      this.ctx.vscode.postMessage({
        type: "selectConfigOption",
        configId,
        value,
        sessionId: sessionCtx.sessionId,
        agentId: sessionCtx.agentId,
      });
    });
    this.configOptionDropdowns.set(configId, dropdown);
    return dropdown;
  }
}
