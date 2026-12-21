export const USAGE_RESET_OUTCOMES = ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] as const;

export type UsageResetOutcome = (typeof USAGE_RESET_OUTCOMES)[number];
