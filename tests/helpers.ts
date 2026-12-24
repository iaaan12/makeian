import { parseBlueprint, type Blueprint } from "../src/domain/blueprint";

export function basicBlueprint(): Blueprint {
  return parseBlueprint({
    schemaVersion: "1.0",
    name: "Phase 1 integration",
    modules: [
      {
        id: "manual-1",
        number: 1,
        app: "core",
        module: "manual",
        kind: "trigger",
        enabled: true,
        parameters: {},
      },
      {
        id: "compose-2",
        number: 2,
        app: "core",
        module: "compose",
        kind: "action",
        enabled: true,
        parameters: {
          greeting: "Hola {{1.customer.name}}",
          sourceAmount: "{{1.amount}}",
          firstTag: "{{1.tags[0]}}",
        },
      },
      {
        id: "merge-3",
        number: 3,
        app: "core",
        module: "merge",
        kind: "action",
        enabled: true,
        parameters: {
          summary: "{{2.greeting}} | monto={{1.amount}}",
          previous: "{{2}}",
        },
      },
    ],
    connections: [
      { id: "c1", from: "manual-1", to: "compose-2" },
      { id: "c2", from: "compose-2", to: "merge-3" },
    ],
  });
}

export const triggerInput = {
  customer: { name: "Ian" },
  amount: 42,
  tags: ["local", "test"],
};
