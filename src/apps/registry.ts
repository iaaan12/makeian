import type { AppDefinition, AppManifest, ModuleDefinition } from "./types";
import { appManifestSchema, moduleManifestSchema } from "./schema";

export class AppRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppRegistryError";
  }
}

export class AppRegistry {
  private readonly apps = new Map<string, AppDefinition>();

  register(app: AppDefinition): void {
    const manifest = appManifestSchema.parse(app.manifest) as AppManifest;
    if (this.apps.has(manifest.id)) {
      throw new AppRegistryError(`App ${manifest.id} is already registered`);
    }
    if (!app.modules || typeof app.modules !== "object" || Array.isArray(app.modules)) {
      throw new AppRegistryError(`App ${manifest.id} must expose a modules object`);
    }
    const manifestIds = new Set(manifest.modules.map((module) => module.id));
    for (const moduleId of Object.keys(app.modules)) {
      if (!manifestIds.has(moduleId)) {
        throw new AppRegistryError(`Module ${moduleId} is implemented but missing from manifest for app ${manifest.id}`);
      }
    }
    const canonicalModules: Record<string, ModuleDefinition> = {};
    for (const module of manifest.modules) {
      const implementation = app.modules[module.id] as ModuleDefinition | undefined;
      if (!implementation) {
        throw new AppRegistryError(`Module ${module.id} is declared but has no executor in app ${manifest.id}`);
      }
      if (typeof implementation.execute !== "function") {
        throw new AppRegistryError(`Module ${manifest.id}.${module.id} executor must be a function`);
      }
      let implementationManifest;
      try {
        implementationManifest = moduleManifestSchema.parse(implementation.manifest);
      } catch (error) {
        throw new AppRegistryError(`Module ${manifest.id}.${module.id} has an invalid runtime manifest: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (implementationManifest.id !== module.id || implementationManifest.kind !== module.kind) {
        throw new AppRegistryError(
          `Module ${manifest.id}.${module.id} runtime manifest does not match canonical id/kind (${implementationManifest.id}/${implementationManifest.kind} vs ${module.id}/${module.kind})`,
        );
      }
      canonicalModules[module.id] = { manifest: module, execute: implementation.execute };
    }
    this.apps.set(manifest.id, { manifest, modules: canonicalModules });
  }

  resolve(appId: string, moduleId: string): ModuleDefinition {
    const app = this.apps.get(appId);
    if (!app) {
      throw new AppRegistryError(`App ${appId} is not installed`);
    }
    const module = app.modules[moduleId];
    if (!module) {
      throw new AppRegistryError(`Module ${appId}.${moduleId} is not installed`);
    }
    return module;
  }

  manifest(appId: string): AppManifest {
    const app = this.apps.get(appId);
    if (!app) throw new AppRegistryError(`App ${appId} is not installed`);
    return app.manifest;
  }

  manifests() {
    return [...this.apps.values()].map((app) => app.manifest);
  }
}
