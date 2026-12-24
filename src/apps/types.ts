import type { BlueprintModule, ModuleKind } from "../domain/blueprint";
import type { JsonValue } from "../domain/json";

export type AuthType = "none" | "apiKey" | "bearer" | "basic" | "oauth2" | "customHeaders";
export type AppModuleKind = Extract<ModuleKind, "trigger" | "action" | "search">;

export type AuthDefinition =
  | { type: "none"; label?: string }
  | { type: "apiKey"; label?: string }
  | { type: "bearer"; label?: string }
  | { type: "basic"; label?: string }
  | {
      type: "oauth2";
      label?: string;
      authorizationUrl?: string;
      tokenUrl?: string;
      scopes?: string[];
    }
  | { type: "customHeaders"; label?: string };

export interface ModuleFieldManifest {
  name: string;
  label: string;
  type: "string" | "number" | "boolean" | "object" | "array" | "date" | "any";
  required?: boolean;
  description?: string;
  default?: JsonValue;
  multiline?: boolean;
  secret?: boolean;
  credentialSurface?: "url" | "headers" | "query" | "body";
  options?: Array<{ label: string; value: string }>;
}

export interface ModuleManifest {
  id: string;
  name: string;
  kind: AppModuleKind;
  description?: string;
  input?: ModuleFieldManifest[];
  output?: ModuleFieldManifest[];
  connection?: "none" | "optional" | "required";
  connectionAuth?: AuthType[];
}

export interface AppManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  auth: AuthDefinition | AuthDefinition[];
  connectionFields?: ModuleFieldManifest[];
  modules: ModuleManifest[];
}

export interface ResolvedConnection {
  id: string;
  name: string;
  appId: string;
  authType: AuthType;
  settings: Record<string, JsonValue>;
  credentials: Record<string, JsonValue>;
  secretValues: string[];
}

export interface ConnectionResolver {
  resolve(connectionId: string, appId: string, allowedAuthTypes?: AuthType[]): ResolvedConnection;
}

export interface ModuleExecutionContext {
  module: BlueprintModule;
  inputBundle: JsonValue;
  triggerPayload: JsonValue;
  parameters: Record<string, JsonValue>;
  connection?: ResolvedConnection;
  signal: AbortSignal;
}

export interface ModuleExecutionResult {
  bundles: JsonValue[];
}

export type ModuleExecutor = (context: ModuleExecutionContext) => Promise<ModuleExecutionResult> | ModuleExecutionResult;

export interface ModuleDefinition {
  manifest: ModuleManifest;
  execute: ModuleExecutor;
}

export interface AppDefinition {
  manifest: AppManifest;
  modules: Record<string, ModuleDefinition>;
}

export function authDefinitions(manifest: AppManifest): AuthDefinition[] {
  return Array.isArray(manifest.auth) ? manifest.auth : [manifest.auth];
}

export function supportedAuthTypes(manifest: AppManifest): AuthType[] {
  return authDefinitions(manifest).map((auth) => auth.type);
}
