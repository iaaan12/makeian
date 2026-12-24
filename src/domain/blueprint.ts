import { z } from "zod";
import { jsonObjectSchema } from "./json";

export const moduleKindSchema = z.enum([
  "trigger",
  "action",
  "search",
  "router",
  "iterator",
  "aggregator",
]);

export type ModuleKind = z.infer<typeof moduleKindSchema>;

export const blueprintModuleSchema = z.object({
  id: z.string().min(1),
  number: z.number().int().positive(),
  app: z.string().min(1),
  module: z.string().min(1),
  kind: moduleKindSchema,
  name: z.string().min(1).optional(),
  connectionId: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  parameters: jsonObjectSchema.default({}),
  position: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .optional(),
});

export const routeFilterSchema = z.object({
  label: z.string().optional(),
  expression: z.string().min(1).optional(),
});

export const blueprintConnectionSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  filter: routeFilterSchema.optional(),
});

export const executionSettingsSchema = z.object({
  timeoutMs: z.number().int().min(100).max(3_600_000).default(30_000),
  maxBundleBytes: z.number().int().min(1_024).max(100 * 1024 * 1024).default(1_048_576),
  maxOperations: z.number().int().min(1).max(1_000_000).default(10_000),
  maxIterationDepth: z.number().int().min(1).max(1_000).default(100),
});

export const blueprintSchema = z.object({
  schemaVersion: z.literal("1.0"),
  name: z.string().min(1).optional(),
  modules: z.array(blueprintModuleSchema).min(1),
  connections: z.array(blueprintConnectionSchema).default([]),
  settings: executionSettingsSchema.default({
    timeoutMs: 30_000,
    maxBundleBytes: 1_048_576,
    maxOperations: 10_000,
    maxIterationDepth: 100,
  }),
});

export type BlueprintModule = z.infer<typeof blueprintModuleSchema>;
export type BlueprintConnection = z.infer<typeof blueprintConnectionSchema>;
export type ExecutionSettings = z.infer<typeof executionSettingsSchema>;
export type Blueprint = z.infer<typeof blueprintSchema>;

export function parseBlueprint(input: unknown): Blueprint {
  return blueprintSchema.parse(input);
}
