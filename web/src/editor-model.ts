import type { AppManifest, ModuleManifest } from "../../src/apps/types";
import type { Blueprint, BlueprintConnection, BlueprintModule } from "../../src/domain/blueprint";
import type { JsonValue } from "../../src/domain/json";

const defaultSettings = {
  timeoutMs: 30_000,
  maxBundleBytes: 1_048_576,
  maxOperations: 10_000,
  maxIterationDepth: 100,
};

export interface PaletteModule {
  app: AppManifest;
  module: ModuleManifest;
}

const phase2ExecutableKinds = new Set(["trigger", "action", "search"]);

export function paletteModules(apps: AppManifest[]): PaletteModule[] {
  return apps.flatMap((app) => app.modules
    .filter((module) => phase2ExecutableKinds.has(module.kind))
    .map((module) => ({ app, module })));
}

export function buildStarterBlueprint(
  apps: AppManifest[],
  scenarioName: string,
  idFactory: () => string = () => crypto.randomUUID(),
): Blueprint {
  const trigger = paletteModules(apps).find(({ module }) => module.kind === "trigger");
  if (!trigger) throw new Error("No hay ningún trigger instalado para crear un escenario");
  return {
    schemaVersion: "1.0",
    name: scenarioName,
    modules: [
      {
        id: idFactory(),
        number: 1,
        app: trigger.app.id,
        module: trigger.module.id,
        kind: trigger.module.kind,
        name: trigger.module.name,
        enabled: true,
        parameters: {},
        position: { x: 80, y: 180 },
      },
    ],
    connections: [],
    settings: { ...defaultSettings },
  };
}

export function addModuleToBlueprint(
  blueprint: Blueprint,
  item: PaletteModule,
  idFactory: () => string = () => crypto.randomUUID(),
): Blueprint {
  const nextNumber = Math.max(0, ...blueprint.modules.map((module) => module.number)) + 1;
  const defaultParameters: Record<string, JsonValue> = {};
  for (const field of item.module.input ?? []) {
    if (field.default !== undefined) defaultParameters[field.name] = field.default;
  }
  const nextModule: BlueprintModule = {
    id: idFactory(),
    number: nextNumber,
    app: item.app.id,
    module: item.module.id,
    kind: item.module.kind,
    name: item.module.name,
    enabled: true,
    parameters: defaultParameters,
    position: { x: 120 + (blueprint.modules.length % 4) * 230, y: 160 + Math.floor(blueprint.modules.length / 4) * 180 },
  };
  return { ...blueprint, modules: [...blueprint.modules, nextModule] };
}

export function connectBlueprint(
  blueprint: Blueprint,
  from: string,
  to: string,
  idFactory: () => string = () => crypto.randomUUID(),
): Blueprint {
  if (from === to || blueprint.connections.some((connection) => connection.from === from && connection.to === to)) {
    return blueprint;
  }
  const connection: BlueprintConnection = { id: idFactory(), from, to };
  return { ...blueprint, connections: [...blueprint.connections, connection] };
}

export function removeModules(blueprint: Blueprint, moduleIds: Set<string>): Blueprint {
  return {
    ...blueprint,
    modules: blueprint.modules.filter((module) => !moduleIds.has(module.id)),
    connections: blueprint.connections.filter(
      (connection) => !moduleIds.has(connection.from) && !moduleIds.has(connection.to),
    ),
  };
}

export function validationMessages(result: {
  graph?: { issues?: Array<{ message: string }> };
  apps?: Array<{ message: string }>;
  mappings?: Array<{ message: string }>;
}): string[] {
  return [
    ...(result.graph?.issues ?? []),
    ...(result.apps ?? []),
    ...(result.mappings ?? []),
  ].map((issue) => issue.message);
}

export function moduleDisplayName(apps: AppManifest[], module: BlueprintModule): string {
  const app = apps.find((candidate) => candidate.id === module.app);
  const manifest = app?.modules.find((candidate) => candidate.id === module.module);
  return module.name ?? manifest?.name ?? `${module.app}.${module.module}`;
}
