import { DiffSummary } from "../widget/diff-summary";
import { PlanView } from "../widget/plan-view";
import type { AuxiliaryPanelElements, DiffChange, PlanEntry } from "../types";
import type { WebviewContext } from "../context";
import { getRequiredElement } from "../widget/dom";

/**
 * Groups side-channel panels (plan, diff summary) that sit outside the
 * message stream but are still part of the chat session state.
 *
 * Renders from the SessionStore: plan and diff changes arrive as committed
 * store changes for the active session, so background-session traffic never
 * clobbers the visible panels.
 */
export class AuxiliaryPanelsComponent {
  readonly elements: AuxiliaryPanelElements;
  private planView?: PlanView;
  private diffSummary?: DiffSummary;

  constructor(
    private ctx: WebviewContext,
    options?: {
      elements?: AuxiliaryPanelElements;
    }
  ) {
    this.elements = options?.elements ?? {
      planContainer: getRequiredElement(ctx.doc, "agent-plan-container"),
      diffSummaryContainer: getRequiredElement(
        ctx.doc,
        "diff-summary-container"
      ),
    };

    this.planView = new PlanView({
      container: this.elements.planContainer,
    });

    this.diffSummary = new DiffSummary({
      container: this.elements.diffSummaryContainer,
      ctx,
    });

    const isActiveSession = (sessionId: string): boolean =>
      sessionId === ctx.sessionStore.getActiveSessionId();

    ctx.sessionStore.watchActive(() => this.restoreFromSession());
    ctx.sessionStore.watch("plan", (sessionId, plan) => {
      if (!isActiveSession(sessionId)) return;
      if (plan?.entries) {
        this.showPlan(plan.entries);
      } else {
        this.hidePlan();
      }
    });
    ctx.sessionStore.watch("diffChanges", (sessionId, changes) => {
      if (!isActiveSession(sessionId)) return;
      if (changes.length > 0) {
        this.setDiffChanges(changes);
      } else {
        this.clearDiff();
      }
    });
  }

  // -------------------------------------------------------------------
  // Store-driven rendering
  // -------------------------------------------------------------------

  /** Re-render both panels from the active session's store record. */
  private restoreFromSession(): void {
    const session = this.ctx.sessionStore.getActiveSession();
    if (session?.plan?.entries) {
      this.showPlan(session.plan.entries);
    } else {
      this.hidePlan();
    }
    if (session?.diffChanges && session.diffChanges.length > 0) {
      this.setDiffChanges(session.diffChanges);
    } else {
      this.clearDiff();
    }
  }

  // -------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------

  showPlan(entries: PlanEntry[]): void {
    this.planView?.show(entries);
  }

  hidePlan(): void {
    this.planView?.hide();
  }

  clearDiff(): void {
    this.diffSummary?.clear();
  }

  setDiffChanges(changes: DiffChange[]): void {
    this.diffSummary?.setChanges(changes);
  }
}
