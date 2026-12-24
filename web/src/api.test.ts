import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Phase 2 web API client", () => {
  it("reads app manifests from the backend registry endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { id: "custom", name: "Custom", version: "1", auth: { type: "none" }, modules: [] },
    ]), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.listApps()).resolves.toEqual([
      { id: "custom", name: "Custom", version: "1", auth: { type: "none" }, modules: [] },
    ]);
    expect(fetchMock).toHaveBeenCalledWith("/api/apps", expect.any(Object));
  });

  it("preserves backend 4xx/5xx messages for the visible UI error path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "InvalidBlueprintGraphError", message: "Scenario graph contains a cycle" }),
      { status: 400, headers: { "content-type": "application/json" } },
    )));

    const error = await api.validateBlueprint({} as never).catch((caught) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: "Scenario graph contains a cycle" });
  });

  it("sends the visible scenario version with Run once", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: "success" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await api.runScenario("scenario-1", { hello: "world" }, 7);
    expect(fetchMock).toHaveBeenCalledWith("/api/scenarios/scenario-1/run", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ input: { hello: "world" }, expectedVersion: 7 }),
    }));
  });
});
