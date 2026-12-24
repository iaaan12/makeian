import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AppDefinition } from "../src/apps/types";
import { buildServer } from "../src/server/app";
import { createRuntime } from "../src/runtime";
import type { LocalDatabase } from "../src/storage/database";
import { basicBlueprint, triggerInput } from "./helpers";

let app: FastifyInstance | undefined;
let database: LocalDatabase | undefined;

afterEach(async () => {
  if (app) await app.close();
  database?.close();
  app = undefined;
  database = undefined;
});

describe("Scenario HTTP API", () => {
  it("rejects non-loopback Host and Origin headers to preserve the local-only trust boundary", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service, runtime.connections);

    const badHost = await app.inject({ method: "GET", url: "/api/connections", headers: { host: "attacker.example:3210" } });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.json()).toMatchObject({ error: "LocalOnly" });

    const badOrigin = await app.inject({
      method: "GET",
      url: "/api/connections",
      headers: { host: "127.0.0.1:3210", origin: "http://attacker.example:3210" },
    });
    expect(badOrigin.statusCode).toBe(403);

    const loopback = await app.inject({
      method: "GET",
      url: "/api/connections",
      headers: { host: "localhost:3210", origin: "http://127.0.0.1:5173" },
    });
    expect(loopback.statusCode).toBe(200);

    const ipv6Loopback = await app.inject({
      method: "GET",
      url: "/api/connections",
      headers: { host: "[::1]:3210", origin: "http://[::1]:5173" },
    });
    expect(ipv6Loopback.statusCode).toBe(200);

    const sameOriginStyle = await app.inject({
      method: "GET",
      url: "/api/connections",
      headers: { host: "127.0.0.1:3210" },
    });
    expect(sameOriginStyle.statusCode).toBe(200);

    for (const host of ["localhost:notaport", "[::1]:notaport", "localhost:70000", "127.0.0.2:3210", "localhost.evil:3210"]) {
      const malformedHost = await app.inject({ method: "GET", url: "/api/connections", headers: { host } });
      expect(malformedHost.statusCode, host).toBe(403);
    }

    for (const origin of [
      "ftp://localhost:21",
      "http://user:pass@localhost:5173",
      "http://localhost:5173/path",
      "http://localhost:5173/?q=1",
      "http://localhost:5173/#fragment",
      "null",
      "not a url",
    ]) {
      const malformedOrigin = await app.inject({
        method: "GET",
        url: "/api/connections",
        headers: { host: "localhost:3210", origin },
      });
      expect(malformedOrigin.statusCode, origin).toBe(403);
    }
  });

  it("exposes registry manifests and duplicates a scenario as an inactive copy", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const appsResponse = await app.inject({ method: "GET", url: "/api/apps" });
    expect(appsResponse.statusCode).toBe(200);
    const exposedApps = appsResponse.json();
    const core = exposedApps.find((candidate: { id: string }) => candidate.id === "core");
    expect(core).toMatchObject({ id: "core", name: "Core Tools", version: "1.0.0" });
    expect(core.modules.map((module: { id: string; kind: string }) => ({ id: module.id, kind: module.kind }))).toEqual([
      { id: "manual", kind: "trigger" },
      { id: "compose", kind: "action" },
      { id: "merge", kind: "action" },
    ]);
    const http = exposedApps.find((candidate: { id: string }) => candidate.id === "http");
    expect(http.auth.map((auth: { type: string }) => auth.type)).toEqual([
      "none", "apiKey", "bearer", "basic", "customHeaders", "oauth2",
    ]);
    const databaseManifest = exposedApps.find((candidate: { id: string }) => candidate.id === "database");
    expect(databaseManifest.connectionFields?.map((field: { name: string; type: string }) => [field.name, field.type])).toEqual([
      ["driver", "string"],
      ["filename", "string"],
      ["host", "string"],
      ["port", "number"],
      ["database", "string"],
      ["ssl", "boolean"],
    ]);
    const gmail = exposedApps.find((candidate: { id: string }) => candidate.id === "gmail");
    expect(gmail.version).toBe("1.0.0");
    const gmailOAuth = gmail.auth.find((auth: { type: string }) => auth.type === "oauth2");
    expect(gmailOAuth).toMatchObject({
      type: "oauth2",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: expect.arrayContaining([
        "https://www.googleapis.com/auth/gmail.modify",
        "https://www.googleapis.com/auth/gmail.send",
      ]),
    });
    expect(Object.keys(gmailOAuth).sort()).toEqual(["authorizationUrl", "label", "scopes", "tokenUrl", "type"].sort());

    const source = runtime.service.create({ name: "Source", blueprint: basicBlueprint(), active: true });
    const duplicateResponse = await app.inject({
      method: "POST",
      url: `/api/scenarios/${source.id}/duplicate`,
      payload: { name: "Source copy UI" },
    });
    expect(duplicateResponse.statusCode).toBe(201);
    expect(duplicateResponse.json()).toMatchObject({ name: "Source copy UI", active: false, currentVersion: 1, revision: 1 });
    expect(duplicateResponse.json().id).not.toBe(source.id);
    expect(duplicateResponse.json().blueprint).toEqual(source.blueprint);
  });

  it("supports create, load, update/version, export, import, run and delete", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "API scenario", blueprint: basicBlueprint() },
    });
    expect(createResponse.statusCode).toBe(201);
    const created = createResponse.json();

    const getResponse = await app.inject({ method: "GET", url: `/api/scenarios/${created.id}` });
    expect(getResponse.statusCode).toBe(200);
    expect(getResponse.json().currentVersion).toBe(1);
    expect(getResponse.json().revision).toBe(1);

    const edited = basicBlueprint();
    edited.name = "Edited via API";
    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { active: true, blueprint: edited, expectedRevision: 1 },
    });
    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({ active: true, currentVersion: 2, revision: 2 });

    const versionsResponse = await app.inject({ method: "GET", url: `/api/scenarios/${created.id}/versions` });
    expect(versionsResponse.json().map((item: { version: number }) => item.version)).toEqual([2, 1]);

    const exportResponse = await app.inject({ method: "GET", url: `/api/scenarios/${created.id}/export` });
    expect(exportResponse.statusCode).toBe(200);
    expect(exportResponse.headers["content-disposition"]).toContain(".blueprint.json");
    expect(exportResponse.json().name).toBe("Edited via API");

    const importResponse = await app.inject({
      method: "POST",
      url: "/api/scenarios/import",
      payload: { name: "Imported copy", blueprint: exportResponse.json() },
    });
    expect(importResponse.statusCode).toBe(201);
    expect(importResponse.json()).toMatchObject({ name: "Imported copy", currentVersion: 1, revision: 1 });

    const runResponse = await app.inject({
      method: "POST",
      url: `/api/scenarios/${created.id}/run`,
      payload: { input: triggerInput },
    });
    expect(runResponse.statusCode).toBe(200);
    expect(runResponse.json().outputBundles[0].summary).toBe("Hola Ian | monto=42");

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/scenarios/${created.id}?expectedRevision=${updateResponse.json().revision}`,
    });
    expect(deleteResponse.statusCode).toBe(204);
    const missingResponse = await app.inject({ method: "GET", url: `/api/scenarios/${created.id}` });
    expect(missingResponse.statusCode).toBe(404);
  });

  it("rejects an invalid graph before saving it", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);
    const blueprint = basicBlueprint();
    blueprint.connections.push({ id: "bad-cycle", from: "merge-3", to: "manual-1" });

    const response = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "Invalid", blueprint },
    });
    expect(response.statusCode).toBe(400);
  });

  it("rejects blueprints that reference unavailable apps or impossible mappings", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const unknownApp = basicBlueprint();
    unknownApp.modules[1].app = "missing-app";
    const unknownAppResponse = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "Unknown app", blueprint: unknownApp },
    });
    expect(unknownAppResponse.statusCode).toBe(400);
    expect(unknownAppResponse.json().message).toContain("missing-app");

    const impossibleMapping = basicBlueprint();
    impossibleMapping.modules[1].parameters = { future: "{{3.summary}}" };
    const impossibleMappingResponse = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "Impossible mapping", blueprint: impossibleMapping },
    });
    expect(impossibleMappingResponse.statusCode).toBe(400);
    expect(impossibleMappingResponse.json().message).toContain("not upstream");
  });

  it("reports reserved route filters without silently executing them", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const blueprint = basicBlueprint();
    blueprint.connections[0].filter = { label: "Only paid", expression: "{{1.amount}} > 0" };
    const validateResponse = await app.inject({
      method: "POST",
      url: "/api/blueprints/validate",
      payload: { blueprint },
    });
    expect(validateResponse.statusCode).toBe(200);
    expect(validateResponse.json().valid).toBe(false);
    expect(validateResponse.json().apps[0].code).toBe("UNSUPPORTED_ROUTE_FILTER");

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "Filtered", blueprint },
    });
    expect(createResponse.statusCode).toBe(400);
  });

  it("rejects a mapping that depends on a disabled module", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const blueprint = basicBlueprint();
    blueprint.modules[1].enabled = false;
    const response = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "Disabled dependency", blueprint },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toContain("disabled module 2");
  });

  it("returns 400 for malformed JSON and invalid version parameters", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const malformed = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      headers: { "content-type": "application/json" },
      payload: '{"name":',
    });
    expect(malformed.statusCode).toBe(400);

    const created = runtime.service.create({ name: "Version param", blueprint: basicBlueprint() });
    const junkVersion = await app.inject({
      method: "GET",
      url: `/api/scenarios/${created.id}/versions/1junk`,
    });
    expect(junkVersion.statusCode).toBe(400);
    const nonNumericVersion = await app.inject({
      method: "GET",
      url: `/api/scenarios/${created.id}/versions/nope`,
    });
    expect(nonNumericVersion.statusCode).toBe(400);
  });

  it("rejects reconvergent joins until explicit aggregation semantics exist", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const blueprint = basicBlueprint();
    blueprint.modules.splice(2, 0, {
      id: "compose-branch",
      number: 4,
      app: "core",
      module: "compose",
      kind: "action",
      enabled: true,
      parameters: { branch: "B" },
    });
    blueprint.connections = [
      { id: "branch-a", from: "manual-1", to: "compose-2" },
      { id: "branch-b", from: "manual-1", to: "compose-branch" },
      { id: "join-a", from: "compose-2", to: "merge-3" },
      { id: "join-b", from: "compose-branch", to: "merge-3" },
    ];

    const validateResponse = await app.inject({
      method: "POST",
      url: "/api/blueprints/validate",
      payload: { blueprint },
    });
    expect(validateResponse.statusCode).toBe(200);
    expect(validateResponse.json().valid).toBe(false);
    expect(validateResponse.json().apps.some((issue: { code: string }) => issue.code === "UNSUPPORTED_MULTI_INPUT_JOIN")).toBe(true);

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/scenarios",
      payload: { name: "Diamond", blueprint },
    });
    expect(createResponse.statusCode).toBe(400);
  });

  it("rejects Run once when the editor version is stale", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const created = runtime.service.create({ name: "Version race", blueprint: basicBlueprint() });
    const edited = basicBlueprint();
    edited.name = "External version two";
    runtime.service.update(created.id, { blueprint: edited, expectedRevision: created.revision });

    const response = await app.inject({
      method: "POST",
      url: `/api/scenarios/${created.id}/run`,
      payload: { input: triggerInput, expectedVersion: 1 },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().message).toContain("expected v1, current is v2");
    const executions = runtime.database.db
      .prepare("SELECT COUNT(*) AS count FROM executions WHERE scenario_id = ?")
      .get(created.id) as unknown as { count: number };
    expect(executions.count).toBe(0);
  });

  it("rejects a stale blueprint PATCH instead of overwriting a newer version", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const created = runtime.service.create({ name: "Concurrent save", blueprint: basicBlueprint() });
    const first = basicBlueprint();
    first.name = "First writer";
    const second = basicBlueprint();
    second.name = "Stale second writer";

    const firstResponse = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { blueprint: first, expectedRevision: 1 },
    });
    expect(firstResponse.statusCode).toBe(200);
    expect(firstResponse.json().currentVersion).toBe(2);
    expect(firstResponse.json().revision).toBe(2);

    const staleResponse = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { blueprint: second, expectedRevision: 1 },
    });
    expect(staleResponse.statusCode).toBe(409);
    expect(staleResponse.json().message).toContain("expected r1, current is r2");

    const loaded = runtime.service.get(created.id);
    expect(loaded.currentVersion).toBe(2);
    expect(loaded.blueprint.name).toBe("First writer");
  });

  it("rejects stale metadata PATCHes so they cannot adopt a newer blueprint version", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const created = runtime.service.create({ name: "Metadata race", blueprint: basicBlueprint() });
    const externalBlueprint = basicBlueprint();
    externalBlueprint.name = "External v2";
    const external = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { blueprint: externalBlueprint, expectedRevision: 1 },
    });
    expect(external.statusCode).toBe(200);
    expect(external.json().currentVersion).toBe(2);
    expect(external.json().revision).toBe(2);

    const staleRename = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { name: "Stale rename", expectedRevision: 1 },
    });
    expect(staleRename.statusCode).toBe(409);
    expect(staleRename.json().message).toContain("expected r1, current is r2");

    const loaded = runtime.service.get(created.id);
    expect(loaded.currentVersion).toBe(2);
    expect(loaded.name).toBe("Metadata race");
    expect(loaded.blueprint.name).toBe("External v2");
  });

  it("increments revision exactly once for rename, active and blueprint writes while versioning only blueprints", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const created = runtime.service.create({ name: "Revision semantics", blueprint: basicBlueprint() });
    expect(created).toMatchObject({ currentVersion: 1, revision: 1, active: false });

    const renamed = runtime.service.update(created.id, {
      name: "Renamed",
      expectedRevision: created.revision,
    });
    expect(renamed).toMatchObject({ name: "Renamed", currentVersion: 1, revision: 2, active: false });

    const activated = runtime.service.update(created.id, {
      active: true,
      expectedRevision: renamed.revision,
    });
    expect(activated).toMatchObject({ name: "Renamed", currentVersion: 1, revision: 3, active: true });

    const edited = basicBlueprint();
    edited.name = "Blueprint v2";
    const saved = runtime.service.update(created.id, {
      blueprint: edited,
      expectedRevision: activated.revision,
    });
    expect(saved).toMatchObject({ name: "Renamed", currentVersion: 2, revision: 4, active: true });
    expect(runtime.service.listVersions(created.id).map((version) => version.version)).toEqual([2, 1]);
  });

  it("rejects two renames from the same revision without losing the winning name", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);
    const created = runtime.service.create({ name: "Initial", blueprint: basicBlueprint() });

    const winner = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { name: "Writer A", expectedRevision: 1 },
    });
    const stale = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${created.id}`,
      payload: { name: "Writer B", expectedRevision: 1 },
    });

    expect(winner.statusCode).toBe(200);
    expect(winner.json()).toMatchObject({ name: "Writer A", revision: 2, currentVersion: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().message).toContain("expected r1, current is r2");
    expect(runtime.service.get(created.id)).toMatchObject({ name: "Writer A", revision: 2, currentVersion: 1 });
  });

  it("rejects rename-vs-active and metadata-vs-save races by scenario revision", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    const metadata = runtime.service.create({ name: "Metadata", blueprint: basicBlueprint() });
    const renameWinner = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${metadata.id}`,
      payload: { name: "Rename wins", expectedRevision: metadata.revision },
    });
    const staleActive = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${metadata.id}`,
      payload: { active: true, expectedRevision: metadata.revision },
    });
    expect(renameWinner.statusCode).toBe(200);
    expect(staleActive.statusCode).toBe(409);
    expect(runtime.service.get(metadata.id)).toMatchObject({ name: "Rename wins", active: false, revision: 2, currentVersion: 1 });

    const saveRace = runtime.service.create({ name: "Save race", blueprint: basicBlueprint() });
    const activeWinner = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${saveRace.id}`,
      payload: { active: true, expectedRevision: saveRace.revision },
    });
    const edited = basicBlueprint();
    edited.name = "Stale save";
    const staleSave = await app.inject({
      method: "PATCH",
      url: `/api/scenarios/${saveRace.id}`,
      payload: { blueprint: edited, expectedRevision: saveRace.revision },
    });
    expect(activeWinner.statusCode).toBe(200);
    expect(staleSave.statusCode).toBe(409);
    expect(runtime.service.get(saveRace.id)).toMatchObject({ active: true, revision: 2, currentVersion: 1 });
    expect(runtime.service.listVersions(saveRace.id).map((version) => version.version)).toEqual([1]);
  });

  it("rejects a stale scenario delete and allows delete at the current revision", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);
    const created = runtime.service.create({ name: "Delete race", blueprint: basicBlueprint() });
    const renamed = runtime.service.update(created.id, {
      name: "Delete race renamed",
      expectedRevision: created.revision,
    });

    const staleDelete = await app.inject({
      method: "DELETE",
      url: `/api/scenarios/${created.id}?expectedRevision=${created.revision}`,
    });
    expect(staleDelete.statusCode).toBe(409);
    expect(runtime.service.get(created.id)).toMatchObject({ name: "Delete race renamed", revision: renamed.revision });

    const currentDelete = await app.inject({
      method: "DELETE",
      url: `/api/scenarios/${created.id}?expectedRevision=${renamed.revision}`,
    });
    expect(currentDelete.statusCode).toBe(204);
    expect(() => runtime.service.get(created.id)).toThrow("was not found");
  });

  it("rejects delete while Run once is executing and persists the completed execution", async () => {
    const runtime = createRuntime(":memory:");
    database = runtime.database;
    app = buildServer(runtime.service);

    let markStarted!: () => void;
    let releaseRun!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseRun = resolve; });
    const slowApp = {
      manifest: {
        id: "slow-test",
        name: "Slow Test",
        version: "1.0.0",
        auth: { type: "none" },
        modules: [{ id: "manual", name: "Slow manual", kind: "trigger" }],
      },
      modules: {
        manual: {
          manifest: { id: "manual", name: "Slow manual", kind: "trigger" },
          execute: async ({ triggerPayload }) => {
            markStarted();
            await release;
            return { bundles: [triggerPayload] };
          },
        },
      },
    } satisfies AppDefinition;
    runtime.registry.register(slowApp);

    const blueprint = basicBlueprint();
    blueprint.modules[0].app = "slow-test";
    blueprint.modules[0].module = "manual";
    blueprint.modules[0].name = "Slow manual";
    const created = runtime.service.create({ name: "Run delete race", blueprint });

    const runPromise = runtime.service.run(created.id, triggerInput, created.currentVersion);
    await started;

    const blockedDelete = await app.inject({
      method: "DELETE",
      url: `/api/scenarios/${created.id}?expectedRevision=${created.revision}`,
    });
    expect(blockedDelete.statusCode).toBe(409);
    expect(blockedDelete.json().message).toContain("execution in progress");
    expect(runtime.service.get(created.id)).toMatchObject({ revision: 1, currentVersion: 1 });

    releaseRun();
    const run = await runPromise;
    expect(run.status).toBe("success");
    const executions = runtime.database.db
      .prepare("SELECT status, scenario_version FROM executions WHERE scenario_id = ?")
      .all(created.id) as unknown as Array<{ status: string; scenario_version: number }>;
    expect(executions).toEqual([{ status: "success", scenario_version: 1 }]);

    const deleteAfterRun = await app.inject({
      method: "DELETE",
      url: `/api/scenarios/${created.id}?expectedRevision=${created.revision}`,
    });
    expect(deleteAfterRun.statusCode).toBe(204);
  });
});
