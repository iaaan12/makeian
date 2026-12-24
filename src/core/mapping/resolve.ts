import type { JsonValue } from "../../domain/json";

const exactTokenPattern = /^\{\{\s*(\d+)(?:\.([^}]+?))?\s*\}\}$/;
const tokenPattern = /\{\{\s*(\d+)(?:\.([^}]+?))?\s*\}\}/g;

export class MappingResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MappingResolutionError";
  }
}

export type MappingScope = Record<string, JsonValue>;

export interface MappingReference {
  moduleNumber: number;
  path?: string;
  token: string;
}

export function extractMappingReferences(value: JsonValue): MappingReference[] {
  const references: MappingReference[] = [];

  const visit = (current: JsonValue) => {
    if (typeof current === "string") {
      for (const match of current.matchAll(tokenPattern)) {
        references.push({
          moduleNumber: Number.parseInt(match[1], 10),
          path: match[2]?.trim(),
          token: match[0],
        });
      }
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (current !== null && typeof current === "object") {
      for (const item of Object.values(current)) visit(item);
    }
  };

  visit(value);
  return references;
}

function getPath(value: JsonValue, path: string | undefined, token: string): JsonValue {
  if (!path) return value;
  let current: JsonValue = value;
  const segments = path
    .trim()
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);

  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw new MappingResolutionError(`Cannot resolve ${token}: array index ${segment} does not exist`);
      }
      current = current[index];
      continue;
    }
    if (current !== null && typeof current === "object" && segment in current) {
      current = current[segment];
      continue;
    }
    throw new MappingResolutionError(`Cannot resolve ${token}: path ${path} does not exist`);
  }
  return current;
}

function lookup(scope: MappingScope, moduleNumber: string, path: string | undefined, token: string): JsonValue {
  const canonicalModuleNumber = String(Number.parseInt(moduleNumber, 10));
  const value = scope[canonicalModuleNumber];
  if (value === undefined) {
    throw new MappingResolutionError(`Cannot resolve ${token}: module ${canonicalModuleNumber} has no output in this bundle`);
  }
  return getPath(value, path, token);
}

function stringifyInterpolation(value: JsonValue): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function resolveString(value: string, scope: MappingScope): JsonValue {
  const exactMatch = value.match(exactTokenPattern);
  if (exactMatch) {
    return lookup(scope, exactMatch[1], exactMatch[2], exactMatch[0]);
  }

  return value.replace(tokenPattern, (token, moduleNumber: string, path: string | undefined) =>
    stringifyInterpolation(lookup(scope, moduleNumber, path, token)),
  );
}

export function resolveMappedValue(value: JsonValue, scope: MappingScope): JsonValue {
  if (typeof value === "string") {
    return resolveString(value, scope);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveMappedValue(item, scope));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveMappedValue(item, scope)]));
  }
  return value;
}
