import { z } from "zod";
import type { AppRegistry } from "../apps/registry";
import { validateBlueprintAppCompatibility, type AppCompatibilityIssue } from "../apps/validate-blueprint";
import { assertValidBlueprintGraph, validateBlueprintGraph } from "../core/graph/validate";
import { validateBlueprintMappings, type MappingValidationIssue } from "../core/mapping/validate";
import { parseBlueprint, type Blueprint } from "../domain/blueprint";
import { assertJsonValue } from "../domain/json";
import { executeBlueprint } from "../engine/execute";
import type { ExecutionRepository } from "../storage/execution-repository";
import type { ScenarioRepository } from "../storage/scenario-repository";
import type { ConnectionService } from "../connections/service";
import type { ConnectionResolver, ResolvedConnection } from "../apps/types";
import { redactError, redactJson } from "../apps/redact";

export class InvalidExecutableBlueprintError extends Error {
  constructor(
    public readonly appIssues: AppCompatibilityIssue[],
    public readonly mappingIssues: MappingValidationIssue[],
  ) {
    super(
      `Blueprint is not executable: ${[...appIssues, ...mappingIssues]
        .map((issue) => issue.message)
        .join("; ")}`,
    );
    this.name = "InvalidExecutableBlueprintError";
  }
}

export class ScenarioVersionConflictError extends Error {
  constructor(
    public readonly expectedVersion: number,
    public readonly currentVersion: number,
  ) {
    super(`Scenario version changed: expected v${expectedVersion}, current is v${currentVersion}`);
    this.name = "ScenarioVersionConflictError";
  }
}

export class ScenarioBusyError extends Error {
  constructor(public readonly scenarioId: string) {
    super(`Scenario ${scenarioId} has an execution in progress`);
    this.name = "ScenarioBusyError";
  }
}

export class ScenarioService {
  private readonly inFlightRuns = new Map<string, number>();

  constructor(
    private readonly scenarios: ScenarioRepository,
    private readonly executions: ExecutionRepository,
    private readonly registry: AppRegistry,
    private readonly connections?: ConnectionService,
  ) {}

  private connectionIssues(blueprint: Blueprint): AppCompatibilityIssue[] {
    if (!this.connections) return [];
    return blueprint.modules.flatMap((module) => {
      if (!module.enabled) return [];
      const message = this.connections!.validateModuleConnection({
        appId: module.app,
        moduleId: module.module,
        connectionId: module.connectionId,
      });
      return message ? [{ code: "CONNECTION_ERROR" as const, message, moduleId: module.id }] : [];
    });
  }

  private assertExecutable(blueprint: Blueprint): void {
    assertValidBlueprintGraph(blueprint);
    const appIssues = [...validateBlueprintAppCompatibility(blueprint, this.registry), ...this.connectionIssues(blueprint)];
    const mappingIssues = validateBlueprintMappings(blueprint);
    if (appIssues.length > 0 || mappingIssues.length > 0) {
      throw new InvalidExecutableBlueprintError(appIssues, mappingIssues);
    }
  }

  validateBlueprint(input: unknown) {
    const parsed = parseBlueprint(input);
    const graph = validateBlueprintGraph(parsed);
    const apps = graph.valid
      ? [...validateBlueprintAppCompatibility(parsed, this.registry), ...this.connectionIssues(parsed)]
      : [];
    const mappings = graph.valid ? validateBlueprintMappings(parsed) : [];
    return {
      valid: graph.valid && apps.length === 0 && mappings.length === 0,
      blueprint: parsed,
      graph,
      apps,
      mappings,
    };
  }

  create(input: { name: string; blueprint: unknown; active?: boolean }) {
    const blueprint = parseBlueprint(input.blueprint);
    this.assertExecutable(blueprint);
    return this.scenarios.create({ name: input.name, blueprint, active: input.active });
  }

  list() {
    return this.scenarios.list();
  }

  listApps() {
    return this.registry.manifests();
  }

  get(id: string) {
    return this.scenarios.get(id);
  }

  update(id: string, input: { expectedRevision: number; name?: string; active?: boolean; blueprint?: unknown }) {
    const blueprint = input.blueprint === undefined ? undefined : parseBlueprint(input.blueprint);
    if (blueprint) {
      this.assertExecutable(blueprint);
    }
    return this.scenarios.update(id, {
      expectedRevision: input.expectedRevision,
      name: input.name,
      active: input.active,
      blueprint,
    });
  }

  delete(id: string, expectedRevision: number) {
    if ((this.inFlightRuns.get(id) ?? 0) > 0) {
      throw new ScenarioBusyError(id);
    }
    this.scenarios.delete(id, expectedRevision);
  }

  duplicate(id: string, name?: string) {
    const source = this.scenarios.get(id);
    return this.scenarios.create({
      name: name ?? `${source.name} copy`,
      blueprint: source.blueprint,
      active: false,
    });
  }

  importBlueprint(input: { name?: string; blueprint: unknown }) {
    const blueprint = parseBlueprint(input.blueprint);
    this.assertExecutable(blueprint);
    return this.scenarios.create({
      name: input.name ?? blueprint.name ?? "Imported scenario",
      blueprint,
      active: false,
    });
  }

  exportBlueprint(id: string): Blueprint {
    return this.scenarios.get(id).blueprint;
  }

  listVersions(id: string) {
    return this.scenarios.listVersions(id);
  }

  getVersion(id: string, version: number) {
    return this.scenarios.getVersion(id, version);
  }

  async run(id: string, triggerInput: unknown, expectedVersion?: number) {
    const scenario = this.scenarios.get(id);
    if (expectedVersion !== undefined && scenario.currentVersion !== expectedVersion) {
      throw new ScenarioVersionConflictError(expectedVersion, scenario.currentVersion);
    }
    const payload = assertJsonValue(triggerInput ?? {});
    const startedAt = new Date().toISOString();
    const snapshot = new Map<string, ResolvedConnection>();
    if (this.connections) {
      for (const module of scenario.blueprint.modules) {
        if (!module.enabled || !module.connectionId || snapshot.has(module.connectionId)) continue;
        const definition = this.registry.resolve(module.app, module.module);
        snapshot.set(
          module.connectionId,
          this.connections.resolve(module.connectionId, module.app, definition.manifest.connectionAuth),
        );
      }
    }
    const connectionResolver: ConnectionResolver = {
      resolve: (connectionId, appId, allowedAuthTypes) => {
        const connection = snapshot.get(connectionId);
        if (!connection) throw new Error(`Connection ${connectionId} is not available in this Run once snapshot`);
        if (connection.appId !== appId) throw new Error(`Connection ${connectionId} belongs to app ${connection.appId}, not ${appId}`);
        if (allowedAuthTypes?.length && !allowedAuthTypes.includes(connection.authType)) {
          throw new Error(`Connection ${connectionId} uses incompatible auth type ${connection.authType}`);
        }
        return connection;
      },
    };
    const secrets = [...snapshot.values()].flatMap((connection) => connection.secretValues);
    const safePayload = redactJson(payload, secrets);
    this.inFlightRuns.set(id, (this.inFlightRuns.get(id) ?? 0) + 1);
    try {
      const result = await executeBlueprint({
        blueprint: scenario.blueprint,
        registry: this.registry,
        triggerPayload: payload,
        connectionResolver: snapshot.size ? connectionResolver : undefined,
      });
      const safeResult = {
        ...result,
        outputBundles: result.outputBundles.map((bundle) => redactJson(bundle, secrets)),
        steps: result.steps.map((step) => ({
          ...step,
          inputBundles: step.inputBundles.map((bundle) => redactJson(bundle, secrets)),
          outputBundles: step.outputBundles.map((bundle) => redactJson(bundle, secrets)),
        })),
      };
      const execution = this.executions.recordSuccess({
        scenarioId: scenario.id,
        scenarioVersion: scenario.currentVersion,
        triggerInput: safePayload,
        result: safeResult,
      });
      return { executionId: execution.id, scenarioId: scenario.id, scenarioVersion: scenario.currentVersion, ...safeResult };
    } catch (error) {
      const safeError = redactError(error, secrets);
      this.executions.recordError({
        scenarioId: scenario.id,
        scenarioVersion: scenario.currentVersion,
        triggerInput: safePayload,
        error: safeError,
        startedAt,
      });
      throw safeError;
    } finally {
      const remaining = (this.inFlightRuns.get(id) ?? 1) - 1;
      if (remaining <= 0) this.inFlightRuns.delete(id);
      else this.inFlightRuns.set(id, remaining);
    }
  }
}

export const createScenarioInputSchema = z.object({
  name: z.string().min(1),
  blueprint: z.unknown(),
  active: z.boolean().optional(),
});

export const updateScenarioInputSchema = z
  .object({
    name: z.string().min(1).optional(),
    blueprint: z.unknown().optional(),
    active: z.boolean().optional(),
    expectedRevision: z.number().int().positive(),
  })
  .refine((value) => value.name !== undefined || value.blueprint !== undefined || value.active !== undefined, {
    message: "At least one field must be provided",
  });

export const deleteScenarioQuerySchema = z.object({
  expectedRevision: z.coerce.number().int().positive(),
});

export const importScenarioInputSchema = z.object({
  name: z.string().min(1).optional(),
  blueprint: z.unknown(),
});

export const runScenarioInputSchema = z.object({
  input: z.unknown().optional().default({}),
  expectedVersion: z.number().int().positive().optional(),
});

export const duplicateScenarioInputSchema = z.object({
  name: z.string().min(1).optional(),
});
