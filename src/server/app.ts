import Fastify, { type FastifyInstance } from "fastify";
import { z, ZodError } from "zod";
import { InvalidBlueprintGraphError } from "../core/graph/validate";
import { AppRegistryError } from "../apps/registry";
import { MappingResolutionError } from "../core/mapping/resolve";
import { ExecutionLimitError } from "../engine/execute";
import {
  createScenarioInputSchema,
  deleteScenarioQuerySchema,
  duplicateScenarioInputSchema,
  InvalidExecutableBlueprintError,
  importScenarioInputSchema,
  runScenarioInputSchema,
  ScenarioBusyError,
  ScenarioVersionConflictError,
  type ScenarioService,
  updateScenarioInputSchema,
} from "../services/scenario-service";
import { ScenarioNotFoundError, ScenarioRevisionConflictError } from "../storage/scenario-repository";
import type { ConnectionService } from "../connections/service";
import {
  ConnectionValidationError,
  createConnectionInputSchema,
  deleteConnectionQuerySchema,
  updateConnectionInputSchema,
} from "../connections/service";
import {
  ConnectionNotFoundError,
  ConnectionRevisionConflictError,
} from "../connections/repository";
import { VaultDecryptionError } from "../connections/crypto";

function isLoopbackHostname(hostname: string): boolean {
  let normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1);
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function isValidPort(port: string | undefined): boolean {
  if (port === undefined) return true;
  if (!/^\d+$/.test(port)) return false;
  const parsed = Number(port);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535;
}

function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  const value = host.trim();
  if (!value) return false;

  if (value.startsWith("[")) {
    const match = /^\[([^\]]+)\](?::([^:]+))?$/.exec(value);
    return Boolean(match && isLoopbackHostname(match[1]) && isValidPort(match[2]));
  }

  const match = /^([^:]+)(?::([^:]+))?$/.exec(value);
  return Boolean(match && isLoopbackHostname(match[1]) && isValidPort(match[2]));
}

function isLoopbackOrigin(origin: string): boolean {
  const url = new URL(origin);
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.pathname !== "/" || url.search || url.hash) return false;
  return isLoopbackHostname(url.hostname);
}

export function buildServer(service: ScenarioService, connections?: ConnectionService): FastifyInstance {
  const app = Fastify({ logger: false });

  app.addHook("onRequest", async (request, reply) => {
    if (!isLoopbackHostHeader(request.headers.host)) {
      return reply.status(403).send({ error: "LocalOnly", message: "Makeian only accepts loopback Host headers" });
    }
    const origin = request.headers.origin;
    if (!origin) return;
    try {
      if (!isLoopbackOrigin(origin)) {
        return reply.status(403).send({ error: "LocalOnly", message: "Makeian only accepts loopback browser origins" });
      }
    } catch {
      return reply.status(403).send({ error: "LocalOnly", message: "Makeian rejected an invalid browser origin" });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ScenarioNotFoundError) {
      return reply.status(404).send({ error: error.name, message: error.message });
    }
    if (error instanceof ScenarioVersionConflictError) {
      return reply.status(409).send({ error: error.name, message: error.message });
    }
    if (error instanceof ScenarioRevisionConflictError) {
      return reply.status(409).send({ error: error.name, message: error.message });
    }
    if (error instanceof ScenarioBusyError) {
      return reply.status(409).send({ error: error.name, message: error.message });
    }
    if (error instanceof ConnectionNotFoundError) {
      return reply.status(404).send({ error: error.name, message: error.message });
    }
    if (error instanceof ConnectionRevisionConflictError) {
      return reply.status(409).send({ error: error.name, message: error.message });
    }
    if (error instanceof ConnectionValidationError) {
      return reply.status(400).send({ error: error.name, message: error.message });
    }
    if (error instanceof VaultDecryptionError) {
      return reply.status(422).send({ error: error.name, message: error.message });
    }
    if (error instanceof ZodError || error instanceof InvalidBlueprintGraphError || error instanceof InvalidExecutableBlueprintError) {
      return reply.status(400).send({ error: error.name, message: error.message });
    }
    if (error instanceof MappingResolutionError || error instanceof AppRegistryError || error instanceof ExecutionLimitError) {
      return reply.status(422).send({ error: error.name, message: error.message });
    }
    if (
      error !== null &&
      typeof error === "object" &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    ) {
      const message = error instanceof Error ? error.message : "Invalid request";
      return reply.status(error.statusCode).send({ error: "BadRequest", message });
    }
    const fallback = error instanceof Error
      ? { error: error.name, message: error.message }
      : { error: "Error", message: "Unexpected error" };
    return reply.status(500).send(fallback);
  });

  app.get("/health", async () => ({ status: "ok" }));

  app.post("/api/blueprints/validate", async (request) => {
    const body = request.body as { blueprint?: unknown };
    return service.validateBlueprint(body?.blueprint);
  });

  app.get("/api/scenarios", async () => service.list());

  app.get("/api/apps", async () => service.listApps());

  if (connections) {
    app.get("/api/connections", async () => connections.list());
    app.get<{ Params: { id: string } }>("/api/connections/:id", async (request) => connections.summary(request.params.id));
    app.post("/api/connections", async (request, reply) => {
      const body = createConnectionInputSchema.parse(request.body);
      return reply.status(201).send(connections.create(body));
    });
    app.patch<{ Params: { id: string } }>("/api/connections/:id", async (request) => {
      const body = updateConnectionInputSchema.parse(request.body);
      return connections.update(request.params.id, body);
    });
    app.delete<{ Params: { id: string }; Querystring: { expectedRevision?: string } }>("/api/connections/:id", async (request, reply) => {
      const query = deleteConnectionQuerySchema.parse(request.query);
      connections.delete(request.params.id, query.expectedRevision);
      return reply.status(204).send();
    });
  }

  app.post("/api/scenarios", async (request, reply) => {
    const body = createScenarioInputSchema.parse(request.body);
    const scenario = service.create(body);
    return reply.status(201).send(scenario);
  });

  app.post("/api/scenarios/import", async (request, reply) => {
    const body = importScenarioInputSchema.parse(request.body);
    const scenario = service.importBlueprint(body);
    return reply.status(201).send(scenario);
  });

  app.get<{ Params: { id: string } }>("/api/scenarios/:id", async (request) => service.get(request.params.id));

  app.patch<{ Params: { id: string } }>("/api/scenarios/:id", async (request) => {
    const body = updateScenarioInputSchema.parse(request.body);
    return service.update(request.params.id, body);
  });

  app.delete<{ Params: { id: string }; Querystring: { expectedRevision?: string } }>("/api/scenarios/:id", async (request, reply) => {
    const query = deleteScenarioQuerySchema.parse(request.query);
    service.delete(request.params.id, query.expectedRevision);
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/scenarios/:id/duplicate", async (request, reply) => {
    const body = duplicateScenarioInputSchema.parse(request.body ?? {});
    const duplicated = service.duplicate(request.params.id, body.name);
    return reply.status(201).send(duplicated);
  });

  app.get<{ Params: { id: string } }>("/api/scenarios/:id/export", async (request, reply) => {
    const blueprint = service.exportBlueprint(request.params.id);
    reply.header("content-type", "application/json; charset=utf-8");
    reply.header("content-disposition", `attachment; filename=\"scenario-${request.params.id}.blueprint.json\"`);
    return blueprint;
  });

  app.get<{ Params: { id: string } }>("/api/scenarios/:id/versions", async (request) =>
    service.listVersions(request.params.id),
  );

  app.get<{ Params: { id: string; version: string } }>(
    "/api/scenarios/:id/versions/:version",
    async (request) => {
      const version = z.string().regex(/^[1-9]\d*$/, "Version must be a positive integer").transform(Number).parse(request.params.version);
      return service.getVersion(request.params.id, version);
    },
  );

  app.post<{ Params: { id: string } }>("/api/scenarios/:id/run", async (request) => {
    const body = runScenarioInputSchema.parse(request.body ?? {});
    return service.run(request.params.id, body.input, body.expectedVersion);
  });

  return app;
}
