import { randomUUID } from "node:crypto";
import type { BlueprintExecutionResult } from "../engine/execute";
import type { JsonValue } from "../domain/json";
import type { LocalDatabase } from "./database";

export interface PersistedExecution {
  id: string;
  scenarioId: string;
  scenarioVersion: number;
  status: "success" | "error";
}

export class ExecutionRepository {
  constructor(private readonly database: LocalDatabase) {}

  recordSuccess(input: {
    scenarioId: string;
    scenarioVersion: number;
    triggerInput: JsonValue;
    result: BlueprintExecutionResult;
  }): PersistedExecution {
    const id = randomUUID();
    this.database.db
      .prepare(
        `INSERT INTO executions
         (id, scenario_id, scenario_version, status, trigger_type, input_json, output_json, error_json,
          steps_json, operations, started_at, finished_at, duration_ms)
         VALUES (?, ?, ?, 'success', 'manual', ?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.scenarioId,
        input.scenarioVersion,
        JSON.stringify(input.triggerInput),
        JSON.stringify(input.result.outputBundles),
        JSON.stringify(input.result.steps),
        input.result.operations,
        input.result.startedAt,
        input.result.finishedAt,
        input.result.durationMs,
      );
    return { id, scenarioId: input.scenarioId, scenarioVersion: input.scenarioVersion, status: "success" };
  }

  recordError(input: {
    scenarioId: string;
    scenarioVersion: number;
    triggerInput: JsonValue;
    error: unknown;
    startedAt: string;
  }): PersistedExecution {
    const id = randomUUID();
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(input.startedAt));
    const errorPayload = input.error instanceof Error
      ? { name: input.error.name, message: input.error.message }
      : { name: "Error", message: String(input.error) };
    this.database.db
      .prepare(
        `INSERT INTO executions
         (id, scenario_id, scenario_version, status, trigger_type, input_json, output_json, error_json,
          steps_json, operations, started_at, finished_at, duration_ms)
         VALUES (?, ?, ?, 'error', 'manual', ?, NULL, ?, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        input.scenarioId,
        input.scenarioVersion,
        JSON.stringify(input.triggerInput),
        JSON.stringify(errorPayload),
        input.startedAt,
        finishedAt,
        durationMs,
      );
    return { id, scenarioId: input.scenarioId, scenarioVersion: input.scenarioVersion, status: "error" };
  }
}
