import { HELPER_WORKING_STOP } from "./turn-shape.ts";

const STOP_NOTICE_HEAD = /^PostToolUse:\w+ hook stopped continuation: /;

function recitesStopNotice(said: string): boolean {
  return STOP_NOTICE_HEAD.test(said) && said.replace(STOP_NOTICE_HEAD, "") === HELPER_WORKING_STOP;
}

const NOTICE_HOOK = "PostToolUse:";

export function couldBecomeStopNotice(soFar: string): boolean {
  const said = soFar.trimStart();
  if (said.length <= NOTICE_HOOK.length) return NOTICE_HOOK.startsWith(said);
  if (!said.startsWith(NOTICE_HOOK)) return false;
  const afterTool = said.slice(NOTICE_HOOK.length).replace(/^\w*/, "");
  const rest = ` hook stopped continuation: ${HELPER_WORKING_STOP}`;
  return rest.startsWith(afterTool) || afterTool.trimEnd() === rest;
}

export function enginePlaceholder(message: { model?: unknown } | undefined, text: string): boolean {
  const said = text.trim();
  return recitesStopNotice(said) || (message?.model === "<synthetic>" && said === "No response requested.");
}
