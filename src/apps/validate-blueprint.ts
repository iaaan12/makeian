import type { Blueprint } from "../domain/blueprint";
import type { AppRegistry } from "./registry";
import { AppRegistryError } from "./registry";

export interface AppCompatibilityIssue {
  code:
    | "UNKNOWN_APP_OR_MODULE"
    | "MODULE_KIND_MISMATCH"
    | "MODULE_PARAMETER_ERROR"
    | "CONNECTION_ERROR"
    | "UNSUPPORTED_MODULE_KIND"
    | "UNSUPPORTED_ROUTE_FILTER"
    | "UNSUPPORTED_MULTI_INPUT_JOIN";
  message: string;
  moduleId?: string;
  connectionId?: string;
}

const phase1Kinds = new Set(["trigger", "action", "search"]);
function isSensitiveCredentialKey(key: string): boolean {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  const tokens = key.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const compactMarkers = ["authorization", "proxyauthorization", "cookie", "setcookie", "apikey", "accesstoken", "refreshtoken", "clientsecret", "password", "passwd", "secret", "credential", "signature"];
  if (compactMarkers.some((marker) => compact.includes(marker))) return true;
  if (tokens.some((token) => ["token", "secret", "password", "passwd", "authorization", "cookie", "credential", "signature", "key"].includes(token))) return true;
  return (tokens.includes("api") && tokens.includes("key")) || (tokens.includes("auth") && tokens.includes("key"));
}

function findSensitiveObjectKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findSensitiveObjectKey(item);
      if (nested) return nested;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveCredentialKey(key)) return key;
    const nested = findSensitiveObjectKey(item);
    if (nested) return nested;
  }
  return null;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); }
  catch { return value; }
}

function credentialSurfaceIssue(surface: "url" | "headers" | "query" | "body", value: unknown): string | null {
  if (surface === "headers" || surface === "query") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const key = findSensitiveObjectKey(value);
    return key ? `Credential-like ${surface} key ${key} must be stored in a vault connection, not module parameters` : null;
  }
  if (surface === "body") {
    if (value && typeof value === "object") {
      const key = findSensitiveObjectKey(value);
      return key ? `Credential-like body key ${key} must be stored in a vault connection, not module parameters` : null;
    }
    if (typeof value !== "string" || !value) return null;
    try {
      const parsed = JSON.parse(value) as unknown;
      const key = findSensitiveObjectKey(parsed);
      if (key) return `Credential-like body key ${key} must be stored in a vault connection, not module parameters`;
    } catch {
      // Not JSON; inspect common text/form key-value bodies below.
    }
    const keyValuePattern = /["']?([A-Za-z0-9_.-]+)["']?\s*(?:=|:)\s*/g;
    let match: RegExpExecArray | null;
    while ((match = keyValuePattern.exec(value)) !== null) {
      const candidate = safeDecode(match[1] ?? "");
      if (isSensitiveCredentialKey(candidate)) {
        return `Credential-like body key ${candidate} must be stored in a vault connection, not module parameters`;
      }
    }
    return null;
  }
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return "URL user/password credentials must be stored in a vault connection, not module parameters";
    const key = [...url.searchParams.keys()].find((candidate) => isSensitiveCredentialKey(candidate));
    if (key) return `Credential-like URL query key ${key} must be stored in a vault connection, not module parameters`;
  } catch {
    const query = value.split("?", 2)[1];
    if (query) {
      const key = query.split("&").map((entry) => entry.split("=", 1)[0] ?? "").find((candidate) => isSensitiveCredentialKey(safeDecode(candidate)));
      if (key) return `Credential-like URL query key ${key} must be stored in a vault connection, not module parameters`;
    }
  }
  return null;
}

export function validateBlueprintAppCompatibility(blueprint: Blueprint, registry: AppRegistry): AppCompatibilityIssue[] {
  const issues: AppCompatibilityIssue[] = [];
  for (const module of blueprint.modules) {
    if (!phase1Kinds.has(module.kind)) {
      issues.push({
        code: "UNSUPPORTED_MODULE_KIND",
        message: `Module kind ${module.kind} is reserved by blueprint v1 but is not executable until a later phase`,
        moduleId: module.id,
      });
      continue;
    }
    try {
      const definition = registry.resolve(module.app, module.module);
      if (definition.manifest.kind !== module.kind) {
        issues.push({
          code: "MODULE_KIND_MISMATCH",
          message: `${module.app}.${module.module} is ${definition.manifest.kind}, not ${module.kind}`,
          moduleId: module.id,
        });
      }
      const publicModule = registry.manifest(module.app).modules.find((candidate) => candidate.id === module.module);
      for (const field of publicModule?.input ?? []) {
        const value = module.parameters[field.name];
        if (field.required && (value === undefined || value === null || value === "")) {
          issues.push({
            code: "MODULE_PARAMETER_ERROR",
            message: `${module.app}.${module.module} requires parameter ${field.name}`,
            moduleId: module.id,
          });
        }
        if (field.credentialSurface && value !== undefined) {
          const message = credentialSurfaceIssue(field.credentialSurface, value);
          if (message) {
            issues.push({
              code: "MODULE_PARAMETER_ERROR",
              message: `${module.app}.${module.module}: ${message}`,
              moduleId: module.id,
            });
          }
        }
      }
    } catch (error) {
      if (error instanceof AppRegistryError) {
        issues.push({
          code: "UNKNOWN_APP_OR_MODULE",
          message: error.message,
          moduleId: module.id,
        });
      } else {
        throw error;
      }
    }
  }

  for (const connection of blueprint.connections) {
    if (connection.filter?.expression) {
      issues.push({
        code: "UNSUPPORTED_ROUTE_FILTER",
        message: `Connection ${connection.id} has a filter expression; route filters are introduced in a later phase`,
        connectionId: connection.id,
      });
    }
  }

  const incomingCounts = new Map(blueprint.modules.map((module) => [module.id, 0]));
  for (const connection of blueprint.connections) {
    incomingCounts.set(connection.to, (incomingCounts.get(connection.to) ?? 0) + 1);
  }
  for (const module of blueprint.modules) {
    const incomingCount = incomingCounts.get(module.id) ?? 0;
    if (incomingCount > 1) {
      issues.push({
        code: "UNSUPPORTED_MULTI_INPUT_JOIN",
        message: `Module ${module.id} has ${incomingCount} incoming routes; multi-input joins require explicit aggregation semantics from a later phase`,
        moduleId: module.id,
      });
    }
  }
  return issues;
}
