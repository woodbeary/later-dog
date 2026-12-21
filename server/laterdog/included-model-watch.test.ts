import { afterEach, describe, expect, it, vi } from "vitest";
import { checkIncludedModel, modelWarnings, startIncludedModelWatch } from "./included-model-watch.ts";

const account = () => ({ token: `ldt_${"a".repeat(43)}`, api: "https://cloud.later.dog/v1", included: true as const });
const answering = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

afterEach(() => vi.useRealTimers());

describe("the daily free model check", () => {
  it("warns in the home log when the free model has left the Workers AI catalog", async () => {
    const lines: string[] = [];
    const fetch = answering({ workers: { model: "@cf/moonshotai/kimi-k2.6", listed: false, retiresOn: null }, grok: true });
    const warnings = await checkIncludedModel({ account, fetch: fetch as unknown as typeof globalThis.fetch, log: (line) => lines.push(line) });
    expect(fetch).toHaveBeenCalledWith("https://cloud.later.dog/v1/ai/models", expect.objectContaining({ headers: expect.objectContaining({ authorization: `Bearer ${account().token}` }) }));
    expect(warnings).toEqual(["[included-ai] WARNING: @cf/moonshotai/kimi-k2.6 is no longer in Cloudflare's Workers AI catalog; free chat goes to Grok until TRIAL_AI_WORKERS_MODEL in deploy/laterdog/computers names a current model."]);
    expect(lines).toEqual(warnings);
  });

  it("warns ahead of a planned retirement and when Grok is missing, and stays quiet otherwise", () => {
    expect(modelWarnings({ workers: { model: "m", listed: true, retiresOn: "2027-01-05" }, grok: false })).toEqual([
      "[included-ai] WARNING: Cloudflare retires m on 2027-01-05; move TRIAL_AI_WORKERS_MODEL in deploy/laterdog/computers to a current model before then.",
      "[included-ai] WARNING: the free models have no Grok fallback (no XAI_API_KEY on the computers Worker).",
    ]);
    expect(modelWarnings({ workers: { model: "m", listed: true, retiresOn: null }, grok: true })).toEqual([]);
    expect(modelWarnings({ workers: { model: "m", listed: null, retiresOn: null }, grok: true })).toEqual([]);
    expect(modelWarnings({
      workers: { model: "m", listed: true, retiresOn: "2027-01-05" },
      models: [
        { model: "m", listed: true, retiresOn: "2027-01-05" },
        { model: "@cf/meta/llama-3.2-3b-instruct", listed: false, retiresOn: null },
        { model: "@cf/zai-org/glm-5.3", listed: true, retiresOn: "2027-02-01" },
        { model: "@cf/deepgram/aura-2-en", listed: true, retiresOn: null },
      ],
      grok: true,
    })).toEqual([
      "[included-ai] WARNING: Cloudflare retires m on 2027-01-05; move TRIAL_AI_WORKERS_MODEL in deploy/laterdog/computers to a current model before then.",
      "[included-ai] WARNING: @cf/meta/llama-3.2-3b-instruct is no longer in Cloudflare's Workers AI catalog; update deploy/laterdog/computers to a current model.",
      "[included-ai] WARNING: Cloudflare retires @cf/zai-org/glm-5.3 on 2027-02-01; update deploy/laterdog/computers to a current model before then.",
    ]);
  });

  it("says when the check itself cannot be answered, and does nothing without a key", async () => {
    const lines: string[] = [];
    await checkIncludedModel({ account, fetch: answering({}, 502) as unknown as typeof globalThis.fetch, log: (line) => lines.push(line) });
    await checkIncludedModel({ account, fetch: vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof globalThis.fetch, log: (line) => lines.push(line) });
    expect(lines).toEqual(["[included-ai] model check answered 502", "[included-ai] model check could not reach later.dog's AI service: offline"]);
    const fetch = vi.fn();
    expect(await checkIncludedModel({ account: () => null, fetch: fetch as unknown as typeof globalThis.fetch })).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks first after the start delay and then once a day", async () => {
    vi.useFakeTimers();
    const fetch = answering({ workers: { model: "m", listed: true, retiresOn: null }, grok: true });
    const stop = startIncludedModelWatch({ account, fetch: fetch as unknown as typeof globalThis.fetch, log: () => {}, firstMs: 1_000, everyMs: 10_000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
