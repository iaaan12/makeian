import type { AppDefinition, AppManifest, ModuleDefinition, ModuleExecutor, ModuleManifest } from "./types";
import { appManifestSchema, moduleManifestSchema } from "./schema";

export function defineModule(manifest: ModuleManifest, execute: ModuleExecutor): ModuleDefinition {
  return { manifest: moduleManifestSchema.parse(manifest), execute };
}

export function defineApp(input: { manifest: AppManifest; modules: Record<string, ModuleDefinition> }): AppDefinition {
  const manifest = appManifestSchema.parse(input.manifest) as AppManifest;
  return { manifest, modules: input.modules };
}
