import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { appManifestBaseSchema, appManifestSchema, moduleManifestSchema } from "./schema";
import { defineApp, defineModule } from "./sdk";
import type { AppDefinition, AppManifest, ModuleManifest } from "./types";
import { AppRegistry } from "./registry";
import { performHttpRequest } from "./http-client";
import type { JsonValue } from "../domain/json";

const declarativeHttpSchema = z.object({
  method: z.string().min(1),
  url: z.string().min(1),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  bodyParam: z.string().optional(),
  bodyMode: z.enum(["json", "text"]).optional(),
  responseType: z.enum(["auto", "json", "text"]).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const declarativeModuleSchema = moduleManifestSchema.extend({ http: declarativeHttpSchema });
const declarativeAppSchema = appManifestBaseSchema.omit({ modules: true }).extend({ modules: z.array(declarativeModuleSchema).min(1) });

export class AppLoadError extends Error {
  constructor(public readonly origin: string, message: string) {
    super(`App load failed at ${origin}: ${message}`);
    this.name = "AppLoadError";
  }
}

function template(source: string, parameters: Record<string, JsonValue>): string {
  const withRaw = source.replace(/\{\+([A-Za-z_][A-Za-z0-9_.-]*)\}/g, (_match, key: string) => {
    const value = parameters[key];
    if (value === undefined || value === null) return "";
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  });
  return withRaw.replace(/\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g, (_match, key: string) => {
    const value = parameters[key];
    if (value === undefined || value === null) return "";
    return encodeURIComponent(typeof value === "object" ? JSON.stringify(value) : String(value));
  });
}

function compileDeclarative(raw: unknown, origin: string): AppDefinition {
  let spec: z.infer<typeof declarativeAppSchema>;
  try {
    spec = declarativeAppSchema.parse(raw);
  } catch (error) {
    throw new AppLoadError(origin, error instanceof Error ? error.message : String(error));
  }
  const manifest: AppManifest = {
    ...spec,
    modules: spec.modules.map(({ http: _http, ...module }) => module as ModuleManifest),
  };
  const modules = Object.fromEntries(spec.modules.map((module) => [module.id, defineModule(module, async ({ parameters, connection, signal }) => {
    const query = Object.fromEntries(Object.entries(module.http.query ?? {}).flatMap(([name, parameterName]) => {
      const value = parameters[parameterName];
      return value === undefined ? [] : [[name, value]];
    }));
    const headers = Object.fromEntries(Object.entries(module.http.headers ?? {}).map(([name, value]) => [name, template(value, parameters)]));
    const body = module.http.bodyParam ? parameters[module.http.bodyParam] : undefined;
    const result = await performHttpRequest({
      method: template(module.http.method, parameters),
      url: template(module.http.url, parameters),
      query,
      headers,
      body,
      bodyMode: module.http.bodyMode,
      responseType: module.http.responseType,
      timeoutMs: module.http.timeoutMs,
    }, connection, signal);
    return { bundles: [result] };
  })]));
  return defineApp({ manifest, modules });
}

function loadFile(path: string): AppDefinition {
  const extension = extname(path).toLowerCase();
  try {
    if (extension === ".json") return compileDeclarative(JSON.parse(readFileSync(path, "utf8")), path);
    if (extension === ".yaml" || extension === ".yml") return compileDeclarative(parseYaml(readFileSync(path, "utf8")), path);
    if (extension === ".ts" || extension === ".js" || extension === ".cjs") {
      const loaded = extension === ".ts"
        ? (require("tsx/cjs/api") as { require: (path: string, parent: string) => unknown }).require(path, __filename)
        : require(path);
      const candidate = (loaded as { default?: unknown; app?: unknown }).default ?? (loaded as { app?: unknown }).app ?? loaded;
      const app = candidate as AppDefinition;
      appManifestSchema.parse(app.manifest);
      return app;
    }
    throw new AppLoadError(path, `Unsupported app extension ${extension}`);
  } catch (error) {
    if (error instanceof AppLoadError) throw error;
    throw new AppLoadError(path, error instanceof Error ? error.message : String(error));
  }
}

export function discoverAppFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (entry.isFile() && /(?:^app|\.app)\.(json|ya?ml|ts|js|cjs)$/i.test(entry.name)) found.push(path);
    }
  };
  visit(directory);
  return found.sort();
}

export function loadAppsIntoRegistry(registry: AppRegistry, directory: string): AppDefinition[] {
  const discovered = discoverAppFiles(directory);
  const loaded = discovered.map((path) => ({ path, app: loadFile(path) }));
  const existingIds = new Set(registry.manifests().map((manifest) => manifest.id));
  const stagedIds = new Set<string>();
  const validationRegistry = new AppRegistry();

  for (const { path, app } of loaded) {
    const id = app.manifest.id;
    if (existingIds.has(id) || stagedIds.has(id)) {
      throw new AppLoadError(path, `App ${id} is already registered`);
    }
    try {
      validationRegistry.register(app);
    } catch (error) {
      throw new AppLoadError(path, error instanceof Error ? error.message : String(error));
    }
    stagedIds.add(id);
  }

  for (const { app } of loaded) registry.register(app);
  return loaded.map(({ app }) => app);
}

export function loadSingleApp(path: string): AppDefinition {
  return loadFile(resolve(path));
}
