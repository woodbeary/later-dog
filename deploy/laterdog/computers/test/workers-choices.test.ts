import { describe, expect, it } from "vitest";
import { AI_WORKERS_MODEL, WORKERS_CHOICES, asksWorkers, choosesWorkersModel, workersModelFor } from "../src/ai";

describe("Cloudflare models a person can choose", () => {
  it("sends each listed choice to its own Workers AI model", () => {
    expect(workersModelFor("glm-5.3", AI_WORKERS_MODEL)).toBe("@cf/zai-org/glm-5.3");
    expect(workersModelFor("gpt-oss-120b", AI_WORKERS_MODEL)).toBe("@cf/openai/gpt-oss-120b");
    expect(workersModelFor("qwen3.8-27b", AI_WORKERS_MODEL)).toBe("@cf/qwen/qwen3.8-27b");
  });

  it("keeps the standing model for the default id and for names it does not list", () => {
    expect(AI_WORKERS_MODEL).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    for (const asked of ["kimi-k2.6", "deepseek-v4", "", "toString", "constructor", "@cf/meta/llama-guard-3-8b"]) {
      expect(workersModelFor(asked, AI_WORKERS_MODEL)).toBe(AI_WORKERS_MODEL);
    }
  });

  it("counts every choice as a Workers AI request", () => {
    for (const asked of Object.keys(WORKERS_CHOICES)) {
      expect(choosesWorkersModel(asked)).toBe(true);
      expect(asksWorkers(asked)).toBe(true);
    }
    expect(choosesWorkersModel("kimi-k2.6")).toBe(false);
    expect(asksWorkers("grok-4.3")).toBe(false);
  });
});
