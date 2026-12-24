import { describe, expect, it } from "vitest";
import { validateBlueprintGraph } from "../src/core/graph/validate";
import { parseBlueprint } from "../src/domain/blueprint";
import { basicBlueprint } from "./helpers";

describe("blueprint graph validation", () => {
  it("accepts a valid executable graph", () => {
    expect(validateBlueprintGraph(basicBlueprint())).toEqual({ valid: true, issues: [] });
  });

  it("detects cycles and an incoming edge into the trigger", () => {
    const blueprint = basicBlueprint();
    blueprint.connections.push({ id: "cycle", from: "merge-3", to: "manual-1" });
    const result = validateBlueprintGraph(blueprint);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("CYCLE");
    expect(result.issues.map((issue) => issue.code)).toContain("TRIGGER_HAS_INCOMING");
  });

  it("detects duplicate module numbers and disconnected nodes", () => {
    const blueprint = parseBlueprint({
      schemaVersion: "1.0",
      modules: [
        { id: "t", number: 1, app: "core", module: "manual", kind: "trigger", parameters: {} },
        { id: "a", number: 1, app: "core", module: "compose", kind: "action", parameters: {} },
      ],
      connections: [],
    });
    const result = validateBlueprintGraph(blueprint);
    expect(result.issues.map((issue) => issue.code)).toContain("DUPLICATE_MODULE_NUMBER");
    expect(result.issues.map((issue) => issue.code)).toContain("DISCONNECTED_MODULE");
  });
});
