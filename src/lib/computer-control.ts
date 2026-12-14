export type ComputerControlAction = "take" | "release" | "hand-back" | "dismiss-help";

export interface DesktopViewerState {
  open: boolean;
  contextId: string | null;
  done?: boolean;
}

export const VIEW_ONLY_CONTEXTS = ["cloud-task:", "mac-screen:"] as const;

export function closedViewerAction(state: DesktopViewerState): { botId: string; action: "hand-back" | "release" } | null {
  const contextId = state.contextId;
  if (state.open || !contextId || VIEW_ONLY_CONTEXTS.some(prefix => contextId.startsWith(prefix))) return null;
  return { botId: contextId, action: state.done === true ? "hand-back" : "release" };
}

export interface ComputerControlSnapshot {
  held: boolean;
  helpReason: string | null;
}

export async function transitionComputerControlLease<
  Action extends ComputerControlAction,
  Snapshot extends ComputerControlSnapshot,
>(input: {
  action: Action;
  syncNativeBrowser: boolean;
  requestControl: (action: Action) => Promise<Snapshot>;
  setNativeBrowserControl: (held: boolean) => Promise<boolean>;
}): Promise<Snapshot> {
  const { action, syncNativeBrowser, requestControl, setNativeBrowserControl } = input;
  if (action === "dismiss-help") return requestControl(action);
  if (action === "take" && syncNativeBrowser && !(await setNativeBrowserControl(true))) {
    throw new Error("later.dog could not pause this dog's browser safely");
  }
  const snap = await requestControl(action);
  if (snap.held !== (action === "take")) {
    throw new Error(`later.dog could not ${action === "take" ? "confirm" : "release"} computer control`);
  }
  if (action === "release" && syncNativeBrowser && !(await setNativeBrowserControl(false))) {
    throw new Error("The computer was released, but the browser remains paused for safety");
  }
  return snap;
}
