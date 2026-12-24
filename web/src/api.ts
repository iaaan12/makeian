import type { AppManifest, AuthType } from "../../src/apps/types";
import type { JsonValue } from "../../src/domain/json";
import type { ConnectionSummary } from "../../src/connections/repository";
import type { Blueprint } from "../../src/domain/blueprint";
import type { BlueprintExecutionResult } from "../../src/engine/execute";
import type { ScenarioRecord, ScenarioSummary, ScenarioVersionSummary } from "../../src/storage/scenario-repository";

export interface BlueprintValidation {
  valid: boolean;
  blueprint: Blueprint;
  graph: { valid: boolean; issues: Array<{ code: string; message: string }> };
  apps: Array<{ code: string; message: string }>;
  mappings: Array<{ code: string; message: string }>;
}

export interface RunResult extends BlueprintExecutionResult {
  executionId: string;
  scenarioId: string;
  scenarioVersion: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly payload?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (error) {
    throw new ApiError(error instanceof Error ? error.message : "No se pudo conectar con la API", 0);
  }

  if (!response.ok) {
    const contentType = response.headers.get("content-type") ?? "";
    const payload = contentType.includes("application/json") ? await response.json() : await response.text();
    const message =
      payload && typeof payload === "object" && "message" in payload && typeof payload.message === "string"
        ? payload.message
        : typeof payload === "string" && payload
          ? payload
          : `La API respondió ${response.status}`;
    throw new ApiError(message, response.status, payload);
  }

  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const api = {
  listApps: () => request<AppManifest[]>("/api/apps"),
  listConnections: () => request<ConnectionSummary[]>("/api/connections"),
  createConnection: (input: { name: string; appId: string; authType: AuthType; settings?: Record<string, JsonValue>; credentials?: Record<string, JsonValue> }) =>
    request<ConnectionSummary>("/api/connections", { method: "POST", body: JSON.stringify(input) }),
  updateConnection: (id: string, input: { expectedRevision: number; name?: string; settings?: Record<string, JsonValue>; credentials?: Record<string, JsonValue> }) =>
    request<ConnectionSummary>(`/api/connections/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
  deleteConnection: (id: string, expectedRevision: number) =>
    request<void>(`/api/connections/${id}?expectedRevision=${encodeURIComponent(expectedRevision)}`, { method: "DELETE" }),
  listScenarios: () => request<ScenarioSummary[]>("/api/scenarios"),
  getScenario: (id: string) => request<ScenarioRecord>(`/api/scenarios/${id}`),
  createScenario: (name: string, blueprint: Blueprint) =>
    request<ScenarioRecord>("/api/scenarios", {
      method: "POST",
      body: JSON.stringify({ name, blueprint }),
    }),
  updateScenario: (id: string, input: { expectedRevision: number; name?: string; active?: boolean; blueprint?: Blueprint }) =>
    request<ScenarioRecord>(`/api/scenarios/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  duplicateScenario: (id: string, name?: string) =>
    request<ScenarioRecord>(`/api/scenarios/${id}/duplicate`, {
      method: "POST",
      body: JSON.stringify(name ? { name } : {}),
    }),
  importScenario: (blueprint: Blueprint, name?: string) =>
    request<ScenarioRecord>("/api/scenarios/import", {
      method: "POST",
      body: JSON.stringify({ blueprint, ...(name ? { name } : {}) }),
    }),
  deleteScenario: (id: string, expectedRevision: number) =>
    request<void>(`/api/scenarios/${id}?expectedRevision=${encodeURIComponent(expectedRevision)}`, { method: "DELETE" }),
  validateBlueprint: (blueprint: Blueprint) =>
    request<BlueprintValidation>("/api/blueprints/validate", {
      method: "POST",
      body: JSON.stringify({ blueprint }),
    }),
  listVersions: (id: string) => request<ScenarioVersionSummary[]>(`/api/scenarios/${id}/versions`),
  runScenario: (id: string, input: unknown, expectedVersion: number) =>
    request<RunResult>(`/api/scenarios/${id}/run`, {
      method: "POST",
      body: JSON.stringify({ input, expectedVersion }),
    }),
  async exportBlueprint(id: string): Promise<Blob> {
    const response = await fetch(`/api/scenarios/${id}/export`);
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined);
      const message = payload?.message ?? `La API respondió ${response.status}`;
      throw new ApiError(message, response.status, payload);
    }
    return response.blob();
  },
};
