export const FREE_MODEL_ID = "kimi-k2.6";

export const FREE_CHOICES = [
  { id: FREE_MODEL_ID, label: "DeepSeek V4.1 Flash", servedAs: "deepseek-v4.1-flash" },
  { id: "glm-5.3", label: "GLM 5.3", servedAs: "glm-5.3" },
  { id: "gpt-oss-120b", label: "GPT-OSS 120B", servedAs: "gpt-oss-120b" },
  { id: "qwen3.8-27b", label: "Qwen 3.8 27B", servedAs: "qwen3.8-27b" },
] as const;

export const FREE_GROK_FALLBACK: string = FREE_CHOICES[0].label;
