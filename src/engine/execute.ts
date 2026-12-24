import type { BlueprintModule } from "../domain/blueprint";
import type { JsonValue } from "../domain/json";
import type { AppRegistry } from "../apps/registry";
import type { ConnectionResolver, ModuleExecutionResult } from "../apps/types";
import { topologicalModuleIds } from "../core/graph/validate";
import { resolveMappedValue, type MappingScope } from "../core/mapping/resolve";

interface BundleEnvelope {
  data: JsonValue;
  scope: MappingScope;
}

export interface ExecutionStepResult {
  moduleId: string;
  moduleNumber: number;
  status: "success" | "skipped";
  inputBundles: JsonValue[];
  outputBundles: JsonValue[];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface BlueprintExecutionResult {
  status: "success";
  outputBundles: JsonValue[];
  steps: ExecutionStepResult[];
  operations: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface ExecuteBlueprintOptions {
  blueprint: import("../domain/blueprint").Blueprint;
  registry: AppRegistry;
  connectionResolver?: ConnectionResolver;
  triggerPayload?: JsonValue;
}

export class ExecutionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecutionLimitError";
  }
}

export class ModuleExecutionError extends Error {
  constructor(
    public readonly moduleId: string,
    public readonly moduleNumber: number,
    public readonly appId: string,
    public readonly moduleName: string,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Module ${moduleId} (#${moduleNumber}, ${appId}.${moduleName}) failed: ${detail}`);
    this.name = "ModuleExecutionError";
  }
}

function jsonByteSize(value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ExecutionLimitError("Scenario execution timed out"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function ensureBundleLimit(value: JsonValue, maxBundleBytes: number): void {
  const bytes = jsonByteSize(value);
  if (bytes > maxBundleBytes) {
    throw new ExecutionLimitError(`Bundle size ${bytes} bytes exceeds configured limit ${maxBundleBytes}`);
  }
}

function cloneEnvelope(envelope: BundleEnvelope): BundleEnvelope {
  return { data: envelope.data, scope: { ...envelope.scope } };
}

export async function executeBlueprint(options: ExecuteBlueprintOptions): Promise<BlueprintExecutionResult> {
  const { blueprint, registry } = options;
  const triggerPayload = options.triggerPayload ?? {};
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const deadline = started + blueprint.settings.timeoutMs;
  const controller = new AbortController();
  const order = topologicalModuleIds(blueprint);
  const modulesById = new Map(blueprint.modules.map((module) => [module.id, module]));
  const outgoing = new Map(blueprint.modules.map((module) => [module.id, [] as string[]]));
  const incomingQueues = new Map(blueprint.modules.map((module) => [module.id, [] as BundleEnvelope[]]));
  for (const connection of blueprint.connections) {
    outgoing.get(connection.from)!.push(connection.to);
  }

  const steps: ExecutionStepResult[] = [];
  const sinkBundles: JsonValue[] = [];
  let operations = 0;

  for (const moduleId of order) {
    const module = modulesById.get(moduleId)!;
    const isTrigger = module.kind === "trigger";
    const sourceEnvelopes: BundleEnvelope[] = isTrigger
      ? [{ data: triggerPayload, scope: {} }]
      : incomingQueues.get(moduleId)!;
    if (sourceEnvelopes.length === 0) continue;

    const stepStart = Date.now();
    const inputBundles = sourceEnvelopes.map((envelope) => envelope.data);
    let outputEnvelopes: BundleEnvelope[] = [];

    if (!module.enabled) {
      outputEnvelopes = sourceEnvelopes.map(cloneEnvelope);
    } else {
      const definition = registry.resolve(module.app, module.module);
      if (definition.manifest.kind !== module.kind) {
        throw new Error(
          `Blueprint module ${module.id} declares kind ${module.kind}, but ${module.app}.${module.module} is ${definition.manifest.kind}`,
        );
      }
      const connection = module.connectionId
        ? options.connectionResolver?.resolve(module.connectionId, module.app, definition.manifest.connectionAuth)
        : undefined;

      for (const envelope of sourceEnvelopes) {
        operations += 1;
        if (operations > blueprint.settings.maxOperations) {
          throw new ExecutionLimitError(`Operation count exceeds configured limit ${blueprint.settings.maxOperations}`);
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new ExecutionLimitError("Scenario execution timed out");
        }
        const resolved = resolveMappedValue(module.parameters, envelope.scope);
        if (resolved === null || Array.isArray(resolved) || typeof resolved !== "object") {
          throw new Error(`Resolved parameters for module ${module.id} must be an object`);
        }
        let result: ModuleExecutionResult;
        try {
          result = await withTimeout(
            Promise.resolve(
              definition.execute({
                module,
                inputBundle: envelope.data,
                triggerPayload,
                parameters: resolved,
                connection,
                signal: controller.signal,
              }),
            ),
            remainingMs,
            controller,
          );
        } catch (error) {
          throw new ModuleExecutionError(module.id, module.number, module.app, module.module, error);
        }
        for (const bundle of result.bundles) {
          ensureBundleLimit(bundle, blueprint.settings.maxBundleBytes);
          outputEnvelopes.push({
            data: bundle,
            scope: { ...envelope.scope, [String(module.number)]: bundle },
          });
        }
      }
    }

    const stepEnd = Date.now();
    steps.push({
      moduleId: module.id,
      moduleNumber: module.number,
      status: module.enabled ? "success" : "skipped",
      inputBundles,
      outputBundles: outputEnvelopes.map((envelope) => envelope.data),
      startedAt: new Date(stepStart).toISOString(),
      finishedAt: new Date(stepEnd).toISOString(),
      durationMs: stepEnd - stepStart,
    });

    const destinations = outgoing.get(module.id) ?? [];
    if (destinations.length === 0) {
      sinkBundles.push(...outputEnvelopes.map((envelope) => envelope.data));
      continue;
    }
    for (const destination of destinations) {
      incomingQueues.get(destination)!.push(...outputEnvelopes.map(cloneEnvelope));
    }
  }

  const finished = Date.now();
  return {
    status: "success",
    outputBundles: sinkBundles,
    steps,
    operations,
    startedAt,
    finishedAt: new Date(finished).toISOString(),
    durationMs: finished - started,
  };
}
