import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchModels } from "./kokoro-bridge";

describe("OpenAI-compatible model discovery", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["https://proxy.test/custom/", "https://proxy.test/custom/models"],
    ["https://proxy.test/api/v1/chat/completions/", "https://proxy.test/api/v1/models"],
    [" https://proxy.test/api/v1/responses/ ", "https://proxy.test/api/v1/models"],
    ["http://responses", "http://responses/models"],
  ])("lists models at the API base of %s", async (endpoint, expectedUrl) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ id: "mock" }] }));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchModels(endpoint, "test-key")).resolves.toEqual(["mock"]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({ method: "GET" }));
  });
});
