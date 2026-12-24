import type { Blueprint } from "../../domain/blueprint";

export interface GraphIssue {
  code:
    | "DUPLICATE_MODULE_ID"
    | "DUPLICATE_MODULE_NUMBER"
    | "DUPLICATE_CONNECTION_ID"
    | "UNKNOWN_CONNECTION_SOURCE"
    | "UNKNOWN_CONNECTION_TARGET"
    | "SELF_CONNECTION"
    | "DUPLICATE_CONNECTION"
    | "TRIGGER_COUNT"
    | "TRIGGER_HAS_INCOMING"
    | "DISCONNECTED_MODULE"
    | "CYCLE";
  message: string;
  moduleId?: string;
  connectionId?: string;
}

export interface GraphValidationResult {
  valid: boolean;
  issues: GraphIssue[];
}

export class InvalidBlueprintGraphError extends Error {
  constructor(public readonly issues: GraphIssue[]) {
    super(`Blueprint graph is invalid: ${issues.map((issue) => issue.message).join("; ")}`);
    this.name = "InvalidBlueprintGraphError";
  }
}

function duplicates<T>(values: T[]): Set<T> {
  const seen = new Set<T>();
  const duplicateValues = new Set<T>();
  for (const value of values) {
    if (seen.has(value)) {
      duplicateValues.add(value);
    }
    seen.add(value);
  }
  return duplicateValues;
}

export function validateBlueprintGraph(blueprint: Blueprint): GraphValidationResult {
  const issues: GraphIssue[] = [];
  const moduleIds = new Set(blueprint.modules.map((module) => module.id));

  for (const id of duplicates(blueprint.modules.map((module) => module.id))) {
    issues.push({ code: "DUPLICATE_MODULE_ID", message: `Duplicate module id: ${id}`, moduleId: id });
  }

  for (const number of duplicates(blueprint.modules.map((module) => module.number))) {
    issues.push({
      code: "DUPLICATE_MODULE_NUMBER",
      message: `Duplicate module number: ${number}`,
    });
  }

  for (const id of duplicates(blueprint.connections.map((connection) => connection.id))) {
    issues.push({ code: "DUPLICATE_CONNECTION_ID", message: `Duplicate connection id: ${id}`, connectionId: id });
  }

  const connectionPairs = new Set<string>();
  for (const connection of blueprint.connections) {
    if (!moduleIds.has(connection.from)) {
      issues.push({
        code: "UNKNOWN_CONNECTION_SOURCE",
        message: `Connection ${connection.id} references unknown source ${connection.from}`,
        connectionId: connection.id,
      });
    }
    if (!moduleIds.has(connection.to)) {
      issues.push({
        code: "UNKNOWN_CONNECTION_TARGET",
        message: `Connection ${connection.id} references unknown target ${connection.to}`,
        connectionId: connection.id,
      });
    }
    if (connection.from === connection.to) {
      issues.push({
        code: "SELF_CONNECTION",
        message: `Connection ${connection.id} points module ${connection.from} to itself`,
        connectionId: connection.id,
      });
    }
    const pair = `${connection.from}->${connection.to}`;
    if (connectionPairs.has(pair)) {
      issues.push({
        code: "DUPLICATE_CONNECTION",
        message: `Duplicate connection from ${connection.from} to ${connection.to}`,
        connectionId: connection.id,
      });
    }
    connectionPairs.add(pair);
  }

  const triggers = blueprint.modules.filter((module) => module.kind === "trigger");
  if (triggers.length !== 1) {
    issues.push({
      code: "TRIGGER_COUNT",
      message: `A scenario must contain exactly one trigger; found ${triggers.length}`,
    });
  }

  if (issues.some((issue) => issue.code.startsWith("UNKNOWN_") || issue.code === "DUPLICATE_MODULE_ID")) {
    return { valid: false, issues };
  }

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const module of blueprint.modules) {
    incoming.set(module.id, 0);
    outgoing.set(module.id, []);
  }
  for (const connection of blueprint.connections) {
    incoming.set(connection.to, (incoming.get(connection.to) ?? 0) + 1);
    outgoing.get(connection.from)?.push(connection.to);
  }

  for (const trigger of triggers) {
    if ((incoming.get(trigger.id) ?? 0) > 0) {
      issues.push({
        code: "TRIGGER_HAS_INCOMING",
        message: `Trigger ${trigger.id} cannot have incoming connections`,
        moduleId: trigger.id,
      });
    }
  }

  if (triggers.length === 1) {
    const reachable = new Set<string>();
    const stack = [triggers[0].id];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (reachable.has(current)) continue;
      reachable.add(current);
      for (const next of outgoing.get(current) ?? []) {
        stack.push(next);
      }
    }
    for (const module of blueprint.modules) {
      if (!reachable.has(module.id)) {
        issues.push({
          code: "DISCONNECTED_MODULE",
          message: `Module ${module.id} is not reachable from the trigger`,
          moduleId: module.id,
        });
      }
    }
  }

  const indegree = new Map(incoming);
  const queue = blueprint.modules.filter((module) => (indegree.get(module.id) ?? 0) === 0).map((module) => module.id);
  let visitedCount = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visitedCount += 1;
    for (const next of outgoing.get(current) ?? []) {
      const nextDegree = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }
  if (visitedCount !== blueprint.modules.length) {
    issues.push({ code: "CYCLE", message: "Scenario graph contains a cycle" });
  }

  return { valid: issues.length === 0, issues };
}

export function assertValidBlueprintGraph(blueprint: Blueprint): void {
  const result = validateBlueprintGraph(blueprint);
  if (!result.valid) {
    throw new InvalidBlueprintGraphError(result.issues);
  }
}

export function topologicalModuleIds(blueprint: Blueprint): string[] {
  assertValidBlueprintGraph(blueprint);
  const incoming = new Map(blueprint.modules.map((module) => [module.id, 0]));
  const outgoing = new Map(blueprint.modules.map((module) => [module.id, [] as string[]]));
  for (const connection of blueprint.connections) {
    incoming.set(connection.to, (incoming.get(connection.to) ?? 0) + 1);
    outgoing.get(connection.from)!.push(connection.to);
  }
  const queue = blueprint.modules.filter((module) => incoming.get(module.id) === 0).map((module) => module.id);
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const next of outgoing.get(current) ?? []) {
      const nextDegree = (incoming.get(next) ?? 0) - 1;
      incoming.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }
  return order;
}
