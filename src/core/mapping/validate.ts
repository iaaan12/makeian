import type { Blueprint } from "../../domain/blueprint";
import { extractMappingReferences } from "./resolve";

export interface MappingValidationIssue {
  code: "UNKNOWN_MAPPING_MODULE" | "NON_UPSTREAM_MAPPING_MODULE" | "DISABLED_MAPPING_MODULE";
  message: string;
  moduleId: string;
  token: string;
}

export function validateBlueprintMappings(blueprint: Blueprint): MappingValidationIssue[] {
  const issues: MappingValidationIssue[] = [];
  const modulesByNumber = new Map(blueprint.modules.map((module) => [module.number, module]));
  const parents = new Map(blueprint.modules.map((module) => [module.id, [] as string[]]));
  for (const connection of blueprint.connections) {
    parents.get(connection.to)?.push(connection.from);
  }

  const ancestorCache = new Map<string, Set<string>>();
  const ancestorsOf = (moduleId: string): Set<string> => {
    const cached = ancestorCache.get(moduleId);
    if (cached) return cached;
    const ancestors = new Set<string>();
    const stack = [...(parents.get(moduleId) ?? [])];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (ancestors.has(current)) continue;
      ancestors.add(current);
      stack.push(...(parents.get(current) ?? []));
    }
    ancestorCache.set(moduleId, ancestors);
    return ancestors;
  };

  for (const module of blueprint.modules) {
    const ancestors = ancestorsOf(module.id);
    for (const reference of extractMappingReferences(module.parameters)) {
      const referencedModule = modulesByNumber.get(reference.moduleNumber);
      if (!referencedModule) {
        issues.push({
          code: "UNKNOWN_MAPPING_MODULE",
          message: `Module ${module.id} references unknown module number ${reference.moduleNumber}`,
          moduleId: module.id,
          token: reference.token,
        });
        continue;
      }
      if (!referencedModule.enabled) {
        issues.push({
          code: "DISABLED_MAPPING_MODULE",
          message: `Module ${module.id} references disabled module ${reference.moduleNumber}`,
          moduleId: module.id,
          token: reference.token,
        });
        continue;
      }
      if (!ancestors.has(referencedModule.id)) {
        issues.push({
          code: "NON_UPSTREAM_MAPPING_MODULE",
          message: `Module ${module.id} references module ${reference.moduleNumber}, which is not upstream in its route`,
          moduleId: module.id,
          token: reference.token,
        });
      }
    }
  }

  return issues;
}
