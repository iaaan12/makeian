import { describe, expect, it } from "vitest";
import { MappingResolutionError, resolveMappedValue, type MappingScope } from "../src/core/mapping/resolve";

describe("dynamic mapping", () => {
  const scope: MappingScope = {
    "1": {
      customer: { name: "Ian" },
      amount: 42,
      enabled: true,
      tags: ["first", "second"],
    },
  };

  it("preserves the original type when a field is only one mapping token", () => {
    expect(resolveMappedValue("{{1.amount}}", scope)).toBe(42);
    expect(resolveMappedValue("{{01.amount}}", scope)).toBe(42);
    expect(resolveMappedValue("{{1.enabled}}", scope)).toBe(true);
    expect(resolveMappedValue("{{1.tags}}", scope)).toEqual(["first", "second"]);
  });

  it("interpolates nested paths inside strings and supports array indexes", () => {
    expect(resolveMappedValue("Hola {{1.customer.name}}: {{1.tags[1]}}", scope)).toBe("Hola Ian: second");
  });

  it("resolves mappings recursively inside objects and arrays", () => {
    expect(
      resolveMappedValue(
        {
          user: "{{1.customer}}",
          values: ["{{1.amount}}", "importe={{1.amount}}"],
        },
        scope,
      ),
    ).toEqual({
      user: { name: "Ian" },
      values: [42, "importe=42"],
    });
  });

  it("fails explicitly when a referenced module or path has no value", () => {
    expect(() => resolveMappedValue("{{9.missing}}", scope)).toThrow(MappingResolutionError);
    expect(() => resolveMappedValue("{{1.customer.email}}", scope)).toThrow(MappingResolutionError);
  });
});
