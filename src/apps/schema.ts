import { z } from "zod";
import { jsonValueSchema } from "../domain/json";

export const appModuleKindSchema = z.enum(["trigger", "action", "search"]);

export const authTypeSchema = z.enum(["none", "apiKey", "bearer", "basic", "oauth2", "customHeaders"]);

export const authDefinitionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none"), label: z.string().optional() }),
  z.object({ type: z.literal("apiKey"), label: z.string().optional() }),
  z.object({ type: z.literal("bearer"), label: z.string().optional() }),
  z.object({ type: z.literal("basic"), label: z.string().optional() }),
  z.object({
    type: z.literal("oauth2"),
    label: z.string().optional(),
    authorizationUrl: z.string().url().optional(),
    tokenUrl: z.string().url().optional(),
    scopes: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("customHeaders"), label: z.string().optional() }),
]);

export const moduleFieldManifestSchema = z.object({
  name: z.string().min(1).regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/),
  label: z.string().min(1),
  type: z.enum(["string", "number", "boolean", "object", "array", "date", "any"]),
  required: z.boolean().optional(),
  description: z.string().optional(),
  default: jsonValueSchema.optional(),
  multiline: z.boolean().optional(),
  secret: z.boolean().optional(),
  credentialSurface: z.enum(["url", "headers", "query", "body"]).optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
}).superRefine((field, ctx) => {
  if (field.secret && field.default !== undefined) {
    ctx.addIssue({ code: "custom", message: `Secret field ${field.name} cannot define a default value` });
  }
});

export const moduleManifestSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9_-]*$/),
  name: z.string().min(1),
  kind: appModuleKindSchema,
  description: z.string().optional(),
  input: z.array(moduleFieldManifestSchema).optional(),
  output: z.array(moduleFieldManifestSchema).optional(),
  connection: z.enum(["none", "optional", "required"]).optional(),
  connectionAuth: z.array(authTypeSchema).optional(),
});

export const appManifestBaseSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9_-]*$/),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  auth: z.union([authDefinitionSchema, z.array(authDefinitionSchema).min(1)]),
  connectionFields: z.array(moduleFieldManifestSchema).optional(),
  modules: z.array(moduleManifestSchema).min(1),
});

export const appManifestSchema = appManifestBaseSchema.superRefine((value, ctx) => {
  const ids = new Set<string>();
  const declaredAuthTypes = new Set((Array.isArray(value.auth) ? value.auth : [value.auth]).map((auth) => auth.type));
  for (const [fieldIndex, field] of (value.connectionFields ?? []).entries()) {
    if (field.secret && field.type !== "string") {
      ctx.addIssue({
        code: "custom",
        path: ["connectionFields", fieldIndex, "type"],
        message: `Secret connection field ${field.name} must use string type so it can be redacted safely`,
      });
    }
  }
  for (const [moduleIndex, module] of value.modules.entries()) {
    if (ids.has(module.id)) {
      ctx.addIssue({ code: "custom", message: `Duplicate module id ${module.id}` });
    }
    ids.add(module.id);
    if (module.connection === "none" && module.connectionAuth?.length) {
      ctx.addIssue({
        code: "custom",
        path: ["modules", moduleIndex, "connectionAuth"],
        message: `Module ${module.id} declares connectionAuth but connection is none`,
      });
    }
    for (const authType of module.connectionAuth ?? []) {
      if (!declaredAuthTypes.has(authType)) {
        ctx.addIssue({
          code: "custom",
          path: ["modules", moduleIndex, "connectionAuth"],
          message: `Module ${module.id} requires auth type ${authType}, but app ${value.id} does not declare it`,
        });
      }
    }
    for (const [fieldIndex, field] of (module.input ?? []).entries()) {
      if (field.secret) {
        ctx.addIssue({
          code: "custom",
          path: ["modules", moduleIndex, "input", fieldIndex, "secret"],
          message: `Module input ${module.id}.${field.name} cannot be secret because module parameters are stored in blueprints; use a secret connection field instead`,
        });
      }
      if (field.credentialSurface && !["object", "any", "string"].includes(field.type)) {
        ctx.addIssue({
          code: "custom",
          path: ["modules", moduleIndex, "input", fieldIndex, "credentialSurface"],
          message: `Credential surface ${field.name} must be a string, object, or any field`,
        });
      }
    }
  }
});

export type ParsedAppManifest = z.infer<typeof appManifestSchema>;
