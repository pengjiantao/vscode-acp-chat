import type { ExtensionMessage } from "./types";

/**
 * Session routing context for an incoming extension message: the `sessionId`
 * when the variant carries one, `undefined` otherwise. Several components
 * fall back to the active session, so this mirrors `msg.sessionId || active`.
 */
export function sessionIdOf(msg: ExtensionMessage): string | undefined {
  return "sessionId" in msg ? msg.sessionId : undefined;
}

/**
 * Tab-like creation fields across the three variants that may auto-create a
 * session (`sessionCreated` carries a full `SessionTab`; `streamStart` and
 * `sessionMetadata` carry only a subset).
 */
export function sessionTabFieldsOf(msg: ExtensionMessage): {
  agentId?: string;
  agentName?: string;
  title?: string;
  isLoading?: boolean;
  loadingTitle?: string;
} {
  const tab = msg.type === "sessionCreated" ? msg.session : msg;
  return {
    agentId: "agentId" in tab ? tab.agentId : undefined,
    agentName: "agentName" in tab ? tab.agentName : undefined,
    title: "title" in tab ? tab.title : undefined,
    isLoading: "isLoading" in tab ? tab.isLoading : undefined,
    loadingTitle: "loadingTitle" in tab ? tab.loadingTitle : undefined,
  };
}
