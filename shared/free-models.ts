export const STANDING_FREE_MODEL = "kimi-k2.6";

export const RETIRED_FREE_MODELS: ReadonlySet<string> = new Set(["glm-5.3"]);

export const FREE_MODEL_EFFORT = {
  [STANDING_FREE_MODEL]: { levels: ["none", "low", "high", "max"], standing: "none" },
  "gpt-oss-120b": { levels: ["low", "medium", "high"], standing: "medium" },
  "qwen3.8-27b": { levels: ["none", "low", "medium", "xhigh"], standing: "xhigh" },
} as const;
