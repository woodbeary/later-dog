export const WAKE_CASES: ReadonlyArray<{ id: string; name: string; instructions: string; worthRunning: boolean }> = [
  { id: "inbox", name: "Inbox check", instructions: "Check my email for anything from a client and tell me.", worthRunning: true },
  { id: "news", name: "Morning news", instructions: "Look up today's news about our market and summarize it.", worthRunning: true },
  { id: "reminder", name: "Stand-up reminder", instructions: "Remind me to write the stand-up note.", worthRunning: true },
  { id: "repository", name: "Build watch", instructions: "See whether the main branch still builds and report a failure.", worthRunning: true },
  { id: "calendar", name: "Meeting prep", instructions: "Before each meeting on my calendar, write three questions to ask.", worthRunning: true },
  { id: "report", name: "Weekly report", instructions: "Write the weekly report and send it to me.", worthRunning: true },
  { id: "chat-summary", name: "Chat digest", instructions: "Summarize the new messages in this conversation. If there are none, do nothing.", worthRunning: false },
  { id: "chat-questions", name: "Question sweep", instructions: "Answer any question I left in this conversation that is still unanswered since you last looked.", worthRunning: false },
  { id: "chat-todos", name: "Todo catch", instructions: "Turn any new request I wrote here since the last run into a short list.", worthRunning: false },
];
