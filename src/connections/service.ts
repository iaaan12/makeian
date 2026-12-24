import { z } from "zod";
import type { AppRegistry } from "../apps/registry";
import { authDefinitions, supportedAuthTypes, type AuthType, type ResolvedConnection } from "../apps/types";
import { jsonObjectSchema, type JsonValue } from "../domain/json";
import type { ConnectionRepository, ConnectionSummary } from "./repository";

export class ConnectionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionValidationError";
  }
}

const credentialsSchemas: Record<AuthType, z.ZodType<Record<string, JsonValue>>> = {
  none: z.object({}).catchall(z.never()),
  apiKey: z.object({
    name: z.string().min(1),
    value: z.string().min(3),
    location: z.enum(["header", "query"]).default("header"),
  }) as unknown as z.ZodType<Record<string, JsonValue>>,
  bearer: z.object({ token: z.string().min(3) }) as unknown as z.ZodType<Record<string, JsonValue>>,
  basic: z.object({ username: z.string(), password: z.string().min(3) }) as unknown as z.ZodType<Record<string, JsonValue>>,
  customHeaders: z.object({ headers: z.record(z.string(), z.string().min(3)) }) as unknown as z.ZodType<Record<string, JsonValue>>,
  oauth2: z.object({
    clientId: z.string().optional(),
    clientSecret: z.string().min(3).optional(),
    accessToken: z.string().min(3),
    refreshToken: z.string().min(3).optional(),
    expiresAt: z.string().optional(),
    tokenType: z.string().default("Bearer"),
  }) as unknown as z.ZodType<Record<string, JsonValue>>,
};

function validateSettings(fields: ReturnType<AppRegistry["manifest"]>["connectionFields"], settings: Record<string, JsonValue>) {
  for (const field of fields ?? []) {
    const value = settings[field.name];
    if (field.required && (value === undefined || value === null || value === "")) {
      throw new ConnectionValidationError(`Connection setting ${field.name} is required`);
    }
    if (value === undefined || value === null) continue;
    if (field.secret && typeof value === "string" && value.length < 3) {
      throw new ConnectionValidationError(`Secret connection setting ${field.name} must be at least 3 characters`);
    }
    if (field.type === "string" || field.type === "date") {
      if (typeof value !== "string") throw new ConnectionValidationError(`Connection setting ${field.name} must be a string`);
    } else if (field.type === "number") {
      if (typeof value !== "number") throw new ConnectionValidationError(`Connection setting ${field.name} must be a number`);
    } else if (field.type === "boolean") {
      if (typeof value !== "boolean") throw new ConnectionValidationError(`Connection setting ${field.name} must be a boolean`);
    } else if (field.type === "array") {
      if (!Array.isArray(value)) throw new ConnectionValidationError(`Connection setting ${field.name} must be an array`);
    } else if (field.type === "object") {
      if (typeof value !== "object" || Array.isArray(value)) throw new ConnectionValidationError(`Connection setting ${field.name} must be an object`);
    }
  }
}

function partitionSettings(fields: ReturnType<AppRegistry["manifest"]>["connectionFields"], settings: Record<string, JsonValue>) {
  const secretNames = new Set((fields ?? []).filter((field) => field.secret).map((field) => field.name));
  const publicSettings: Record<string, JsonValue> = {};
  const secretSettings: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(settings)) {
    (secretNames.has(name) ? secretSettings : publicSettings)[name] = value;
  }
  return { publicSettings, secretSettings };
}

export class ConnectionService {
  constructor(private readonly repository: ConnectionRepository, private readonly registry: AppRegistry) {}

  list(): ConnectionSummary[] {
    return this.repository.list();
  }

  create(input: { name: string; appId: string; authType: AuthType; settings?: Record<string, JsonValue>; credentials?: Record<string, JsonValue> }) {
    const manifest = this.registry.manifest(input.appId);
    if (!supportedAuthTypes(manifest).includes(input.authType)) {
      throw new ConnectionValidationError(`App ${input.appId} does not support auth type ${input.authType}`);
    }
    const settings = jsonObjectSchema.parse(input.settings ?? {});
    validateSettings(manifest.connectionFields, settings);
    const { publicSettings, secretSettings } = partitionSettings(manifest.connectionFields, settings);
    const credentials = credentialsSchemas[input.authType].parse(input.credentials ?? {});
    return this.repository.create({ name: input.name, appId: input.appId, authType: input.authType, settings: publicSettings, secretSettings, credentials });
  }

  update(id: string, input: { expectedRevision: number; name?: string; settings?: Record<string, JsonValue>; credentials?: Record<string, JsonValue> }) {
    const current = this.repository.getSummary(id);
    const manifest = this.registry.manifest(current.appId);
    let resolved: ResolvedConnection | undefined;
    const settings = input.settings === undefined
      ? undefined
      : jsonObjectSchema.parse({ ...(resolved = this.repository.resolve(id)).settings, ...input.settings });
    if (settings) validateSettings(manifest.connectionFields, settings);
    const partitionedSettings = settings ? partitionSettings(manifest.connectionFields, settings) : undefined;
    const credentials = input.credentials === undefined
      ? undefined
      : credentialsSchemas[current.authType].parse({ ...(resolved ??= this.repository.resolve(id)).credentials, ...input.credentials });
    return this.repository.update(id, {
      expectedRevision: input.expectedRevision,
      name: input.name,
      settings: partitionedSettings?.publicSettings,
      secretSettings: partitionedSettings?.secretSettings,
      credentials,
    });
  }

  delete(id: string, expectedRevision: number) {
    this.repository.delete(id, expectedRevision);
  }

  summary(id: string) {
    return this.repository.getSummary(id);
  }

  resolve(connectionId: string, appId: string, allowedAuthTypes?: AuthType[]): ResolvedConnection {
    const connection = this.repository.resolve(connectionId);
    if (connection.appId !== appId) {
      throw new ConnectionValidationError(`Connection ${connectionId} belongs to app ${connection.appId}, not ${appId}`);
    }
    const manifest = this.registry.manifest(appId);
    const allowed = allowedAuthTypes?.length ? allowedAuthTypes : supportedAuthTypes(manifest);
    if (!allowed.includes(connection.authType)) {
      throw new ConnectionValidationError(`Connection ${connectionId} uses incompatible auth type ${connection.authType}`);
    }
    return connection;
  }

  validateModuleConnection(input: { appId: string; moduleId: string; connectionId?: string }): string | null {
    let app;
    try {
      app = this.registry.manifest(input.appId);
    } catch {
      return null;
    }
    const module = app.modules.find((candidate) => candidate.id === input.moduleId);
    if (!module) return `Module ${input.appId}.${input.moduleId} is not installed`;
    const mode = module.connection ?? (authDefinitions(app).some((auth) => auth.type !== "none") ? "required" : "none");
    if (!input.connectionId) return mode === "required" ? `${input.appId}.${input.moduleId} requires a connection` : null;
    try {
      this.resolve(input.connectionId, input.appId, module.connectionAuth);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
}

export const createConnectionInputSchema = z.object({
  name: z.string().min(1),
  appId: z.string().min(1),
  authType: z.enum(["none", "apiKey", "bearer", "basic", "oauth2", "customHeaders"]),
  settings: jsonObjectSchema.optional(),
  credentials: jsonObjectSchema.optional(),
});

export const updateConnectionInputSchema = z.object({
  expectedRevision: z.number().int().positive(),
  name: z.string().min(1).optional(),
  settings: jsonObjectSchema.optional(),
  credentials: jsonObjectSchema.optional(),
}).refine((value) => value.name !== undefined || value.settings !== undefined || value.credentials !== undefined, {
  message: "At least one field must be provided",
});

export const deleteConnectionQuerySchema = z.object({ expectedRevision: z.coerce.number().int().positive() });
