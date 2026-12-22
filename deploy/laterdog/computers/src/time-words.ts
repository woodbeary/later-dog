export function timeWords(paid: boolean) {
  return paid
    ? {
        unread: "Your cloud computer time could not be checked. Try again in a minute.",
        ended: "Your cloud computer time has ended.",
        spent: "Your cloud computer time for this period is used up.",
        unsaved: "Your cloud computer time ran out and the computer could not be saved, so it was stopped.",
      }
    : {
        unread: "The free trial could not be checked. Try again in a minute.",
        ended: "This free trial has ended.",
        spent: "This free trial has no minutes left.",
        unsaved: "This free trial ran out of minutes and the computer could not be saved, so it was stopped.",
      };
}
