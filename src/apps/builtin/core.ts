import type { AppDefinition } from "../types";

export const coreApp: AppDefinition = {
  manifest: {
    id: "core",
    name: "Core Tools",
    version: "1.0.0",
    auth: { type: "none" },
    modules: [
      {
        id: "manual",
        name: "Manual trigger",
        kind: "trigger",
        description: "Starts a scenario with the payload supplied by Run once.",
      },
      {
        id: "compose",
        name: "Compose data",
        kind: "action",
        description: "Emits the resolved parameter object as a new bundle.",
      },
      {
        id: "merge",
        name: "Merge data",
        kind: "action",
        description: "Merges resolved parameters into the current object bundle.",
      },
    ],
  },
  modules: {
    manual: {
      manifest: { id: "manual", name: "Manual trigger", kind: "trigger" },
      execute: ({ triggerPayload }) => ({ bundles: [triggerPayload] }),
    },
    compose: {
      manifest: { id: "compose", name: "Compose data", kind: "action" },
      execute: ({ parameters }) => ({ bundles: [parameters] }),
    },
    merge: {
      manifest: { id: "merge", name: "Merge data", kind: "action" },
      execute: ({ inputBundle, parameters }) => {
        if (inputBundle === null || Array.isArray(inputBundle) || typeof inputBundle !== "object") {
          return { bundles: [parameters] };
        }
        return { bundles: [{ ...inputBundle, ...parameters }] };
      },
    },
  },
};
