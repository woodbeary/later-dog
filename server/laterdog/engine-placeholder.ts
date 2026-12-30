import { HELPER_WORKING_STOP } from "./turn-shape.ts";

const STOP_NOTICE_HEAD = /^PostToolUse:\w+ hook stopped continuation: /;

function recitesStopNotice(said: string): boolean {
  return STOP_NOTICE_HEAD.test(said) && said.replace(STOP_NOTICE_HEAD, "") === HELPER_WORKING_STOP;
}

export function enginePlaceholder(message: { model?: unknown } | undefined, text: string): boolean {
  const said = text.trim();
  return recitesStopNotice(said) || (message?.model === "<synthetic>" && said === "No response requested.");
}
