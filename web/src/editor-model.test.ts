import { describe, expect, it } from "vitest";
import type { AppManifest } from "../../src/apps/types";
import { addModuleToBlueprint, buildStarterBlueprint, connectBlueprint, paletteModules, removeModules, validationMessages } from "./editor-model";

const apps = [
  {
    id: "dynamic-test-app",
    name: "Dynamic Test App",
    version: "1.0.0",
    auth: { type: "none" },
    modules: [
      { id: "start", name: "Start", kind: "trigger" },
      { id: "write", name: "Write", kind: "action" },
      { id: "future-router", name: "Future router", kind: "router" },
    ],
  },
] as unknown as AppManifest[];

describe("Phase 2 editor model", () => {
  it("builds the initial scenario from app metadata instead of hardcoding an app", () => {
    const blueprint = buildStarterBlueprint(apps, "UI test", () => "trigger-id");
    expect(blueprint.modules).toEqual([
      expect.objectContaining({
        id: "trigger-id",
        app: "dynamic-test-app",
        module: "start",
        kind: "trigger",
        number: 1,
      }),
    ]);
  });

  it("keeps reserved future module kinds out of the executable Phase 2 palette", () => {
    expect(paletteModules(apps).map(({ module }) => module.id)).toEqual(["start", "write"]);
  });

  it("adds modules, connections and removes their incident edges coherently", () => {
    let blueprint = buildStarterBlueprint(apps, "Flow", () => "trigger");
    blueprint = addModuleToBlueprint(blueprint, { app: apps[0], module: apps[0].modules[1] }, () => "action");
    blueprint = connectBlueprint(blueprint, "trigger", "action", () => "edge-1");
    blueprint = connectBlueprint(blueprint, "trigger", "action", () => "duplicate-edge");

    expect(blueprint.modules[1]).toMatchObject({ id: "action", number: 2 });
    expect(blueprint.connections).toEqual([{ id: "edge-1", from: "trigger", to: "action" }]);

    const removed = removeModules(blueprint, new Set(["action"]));
    expect(removed.modules.map((module) => module.id)).toEqual(["trigger"]);
    expect(removed.connections).toEqual([]);
  });

  it("flattens backend validation issues for visible editor feedback", () => {
    expect(validationMessages({
      graph: { issues: [{ message: "cycle" }] },
      apps: [{ message: "unsupported" }],
      mappings: [{ message: "mapping" }],
    })).toEqual(["cycle", "unsupported", "mapping"]);
  });
});
