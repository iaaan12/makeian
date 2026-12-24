import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SMTPServer } from "smtp-server";
import { createRuntime } from "../src/runtime";
import { buildServer } from "../src/server/app";
import { AppLoadError, discoverAppFiles, loadAppsIntoRegistry, loadSingleApp } from "../src/apps/loader";
import { AppRegistry, AppRegistryError } from "../src/apps/registry";
import { defineApp, defineModule } from "../src/apps/sdk";
import { basicBlueprint } from "./helpers";
import type { Blueprint } from "../src/domain/blueprint";
import { writeFileSync, mkdirSync } from "node:fs";

const folders: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function folder(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix));
  folders.push(path);
  return path;
}

function actionBlueprint(app: string, module: string, parameters: Record<string, any>, connectionId?: string): Blueprint {
  const blueprint = basicBlueprint();
  blueprint.modules = [
    blueprint.modules[0],
    { id: "a2", number: 2, app, module, kind: "action", enabled: true, parameters, ...(connectionId ? { connectionId } : {}) },
  ];
  blueprint.connections = [{ id: "e1", from: blueprint.modules[0].id, to: "a2" }];
  return blueprint;
}

describe("Phase 3 adversarial security and loader cases", () => {
  it("rejects malformed JSON/YAML/TS, validates TS executors, discovers recursively, and rejects duplicates", () => {
    const root = folder("makeian-loader-adversarial-");
    const malformedJson = join(root, "malformed.app.json");
    const malformedYaml = join(root, "malformed.app.yaml");
    const malformedTs = join(root, "malformed.app.ts");
    writeFileSync(malformedJson, "{ nope");
    writeFileSync(malformedYaml, "id: [unterminated");
    writeFileSync(malformedTs, "export default { manifest:");
    expect(() => loadSingleApp(malformedJson)).toThrow(AppLoadError);
    expect(() => loadSingleApp(malformedYaml)).toThrow(AppLoadError);
    expect(() => loadSingleApp(malformedTs)).toThrow(AppLoadError);

    const invalidTsExport = join(root, "invalid-export.app.ts");
    writeFileSync(invalidTsExport, "export default 42;");
    expect(() => loadSingleApp(invalidTsExport)).toThrow(AppLoadError);

    const structurallyInvalid = join(root, "structurally-invalid.app.json");
    writeFileSync(structurallyInvalid, JSON.stringify({ id: "structurally-invalid", name: "Missing version/modules", auth: { type: "none" } }));
    expect(() => loadSingleApp(structurallyInvalid)).toThrow(AppLoadError);

    const invalidKind = join(root, "invalid-kind.app.yaml");
    writeFileSync(invalidKind, `id: invalid-kind\nname: Invalid kind\nversion: "1"\nauth: { type: none }\nmodules:\n  - id: ping\n    name: Ping\n    kind: wizard\n    http: { method: GET, url: 'http://127.0.0.1/' }\n`);
    expect(() => loadSingleApp(invalidKind)).toThrow(AppLoadError);

    const reservedFutureKind = join(root, "reserved-future-kind.app.json");
    writeFileSync(reservedFutureKind, JSON.stringify({
      id: "reserved-future-kind",
      name: "Reserved future kind",
      version: "1",
      auth: { type: "none" },
      modules: [{ id: "route", name: "Route", kind: "router", http: { method: "GET", url: "http://127.0.0.1/" } }],
    }));
    expect(() => loadSingleApp(reservedFutureKind)).toThrow(AppLoadError);

    const invalidAuth = join(root, "invalid-auth.app.json");
    writeFileSync(invalidAuth, JSON.stringify({
      id: "invalid-auth",
      name: "Invalid auth",
      version: "1",
      auth: { type: "magic" },
      modules: [{ id: "ping", name: "Ping", kind: "action", http: { method: "GET", url: "http://127.0.0.1/" } }],
    }));
    expect(() => loadSingleApp(invalidAuth)).toThrow(AppLoadError);

    const badContract = join(root, "bad-contract.app.ts");
    writeFileSync(badContract, `export default { manifest: { id: 'bad-contract', name: 'Bad contract', version: '1', auth: { type: 'none' }, modules: [{ id: 'missing', name: 'Missing', kind: 'action' }] }, modules: {} };`);
    const contractRegistry = new AppRegistry();
    expect(() => contractRegistry.register(loadSingleApp(badContract))).toThrow(/no executor/);

    const mismatchedRuntime = join(root, "mismatched-runtime.app.ts");
    writeFileSync(mismatchedRuntime, `export default { manifest: { id: 'mismatch', name: 'Mismatch', version: '1', auth: { type: 'none' }, modules: [{ id: 'x', name: 'X', kind: 'action' }] }, modules: { x: { manifest: { id: 'x', name: 'X', kind: 'trigger' }, execute: () => ({ bundles: [] }) } } };`);
    expect(() => new AppRegistry().register(loadSingleApp(mismatchedRuntime))).toThrow(/runtime manifest does not match canonical id\/kind/);

    const mismatchedRuntimeId = join(root, "mismatched-runtime-id.app.ts");
    writeFileSync(mismatchedRuntimeId, `export default { manifest: { id: 'mismatch-id', name: 'Mismatch ID', version: '1', auth: { type: 'none' }, modules: [{ id: 'x', name: 'X', kind: 'action' }] }, modules: { x: { manifest: { id: 'different-id', name: 'X', kind: 'action' }, execute: () => ({ bundles: [] }) } } };`);
    expect(() => new AppRegistry().register(loadSingleApp(mismatchedRuntimeId))).toThrow(/runtime manifest does not match canonical id\/kind/);

    const unknownRuntimeModule = join(root, "unknown-runtime-module.app.ts");
    writeFileSync(unknownRuntimeModule, `export default { manifest: { id: 'unknown-runtime', name: 'Unknown runtime', version: '1', auth: { type: 'none' }, modules: [{ id: 'x', name: 'X', kind: 'action' }] }, modules: { x: { manifest: { id: 'x', name: 'X', kind: 'action' }, execute: () => ({ bundles: [] }) }, extra: { manifest: { id: 'extra', name: 'Extra', kind: 'action' }, execute: () => ({ bundles: [] }) } } };`);
    expect(() => new AppRegistry().register(loadSingleApp(unknownRuntimeModule))).toThrow(/implemented but missing from manifest/);

    const incompatibleAuth = join(root, "incompatible-auth.app.json");
    writeFileSync(incompatibleAuth, JSON.stringify({
      id: "incompatible-auth",
      name: "Incompatible auth",
      version: "1",
      auth: { type: "bearer" },
      modules: [{ id: "x", name: "X", kind: "action", connection: "required", connectionAuth: ["basic"], http: { method: "GET", url: "http://127.0.0.1/" } }],
    }));
    expect(() => loadSingleApp(incompatibleAuth)).toThrow(/does not declare it/);

    const recursiveRoot = join(root, "recursive-only");
    const nested = join(recursiveRoot, "vendor", "deep", "sample");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "app.yaml"), `id: nested-app\nname: Nested\nversion: "1"\nauth: { type: none }\nmodules:\n  - id: ping\n    name: Ping\n    kind: action\n    http: { method: GET, url: 'http://127.0.0.1/' }\n`);
    expect(discoverAppFiles(recursiveRoot)).toHaveLength(1);
    const recursiveRegistry = new AppRegistry();
    loadAppsIntoRegistry(recursiveRegistry, recursiveRoot);
    expect(recursiveRegistry.manifest("nested-app").name).toBe("Nested");

    const duplicateRoot = join(root, "duplicates");
    mkdirSync(join(duplicateRoot, "one"), { recursive: true });
    mkdirSync(join(duplicateRoot, "two"), { recursive: true });
    const duplicateManifest = `id: duplicate-app\nname: Duplicate\nversion: "1"\nauth: { type: none }\nmodules:\n  - id: ping\n    name: Ping\n    kind: action\n    http: { method: GET, url: 'http://127.0.0.1/' }\n`;
    writeFileSync(join(duplicateRoot, "one", "app.yaml"), duplicateManifest);
    writeFileSync(join(duplicateRoot, "two", "app.json"), JSON.stringify({
      id: "duplicate-app",
      name: "Duplicate JSON",
      version: "1",
      auth: { type: "none" },
      modules: [{ id: "ping", name: "Ping", kind: "action", http: { method: "GET", url: "http://127.0.0.1/" } }],
    }));
    const duplicateRegistry = new AppRegistry();
    expect(() => loadAppsIntoRegistry(duplicateRegistry, duplicateRoot)).toThrow(/already registered/);
    expect(duplicateRegistry.manifests()).toEqual([]);

    const atomicRoot = join(root, "atomic-failure");
    mkdirSync(atomicRoot, { recursive: true });
    writeFileSync(join(atomicRoot, "a.app.yaml"), `id: valid-before-error\nname: Valid before error\nversion: "1"\nauth: { type: none }\nmodules:\n  - id: ping\n    name: Ping\n    kind: action\n    http: { method: GET, url: 'http://127.0.0.1/' }\n`);
    writeFileSync(join(atomicRoot, "z.app.json"), "{ nope");
    const atomicRegistry = new AppRegistry();
    expect(() => loadAppsIntoRegistry(atomicRegistry, atomicRoot)).toThrow(AppLoadError);
    expect(atomicRegistry.manifests()).toEqual([]);
    rmSync(join(atomicRoot, "z.app.json"), { force: true });
    expect(loadAppsIntoRegistry(atomicRegistry, atomicRoot).map((app) => app.manifest.id)).toEqual(["valid-before-error"]);
    expect(atomicRegistry.manifest("valid-before-error").name).toBe("Valid before error");
  });

  it("encrypts secret connection fields, never returns them from the API, and redacts executor output", async () => {
    const root = folder("makeian-secret-settings-");
    const dbPath = join(root, "secret-settings.sqlite");
    const runtime = createRuntime({ databasePath: dbPath, masterKey: Buffer.alloc(32, 24) });
    const server = buildServer(runtime.service, runtime.connections);
    closers.push(async () => { await server.close(); runtime.database.close(); });
    const privateSetting = "P3_CONNECTION_FIELD_SECRET_N4";

    runtime.registry.register(defineApp({
      manifest: {
        id: "secret-settings-test",
        name: "Secret settings test",
        version: "1",
        auth: { type: "none" },
        connectionFields: [
          { name: "publicSetting", label: "Public", type: "string", required: true },
          { name: "privateSetting", label: "Private", type: "string", required: true, secret: true },
        ],
        modules: [{ id: "show", name: "Show", kind: "action", connection: "required", connectionAuth: ["none"] }],
      },
      modules: {
        show: defineModule({ id: "show", name: "Show", kind: "action", connection: "required", connectionAuth: ["none"] }, ({ connection }) => ({
          bundles: [{ publicSetting: connection?.settings.publicSetting ?? null, privateSetting: connection?.settings.privateSetting ?? null }],
        })),
      },
    }));

    const created = runtime.connections.create({
      name: "Secret settings",
      appId: "secret-settings-test",
      authType: "none",
      settings: { publicSetting: "visible", privateSetting },
      credentials: {},
    });
    expect(created.settings).toEqual({ publicSetting: "visible" });
    expect(runtime.connectionRepository.resolve(created.id).settings).toEqual({ publicSetting: "visible", privateSetting });

    const raw = runtime.database.db.prepare("SELECT settings_json, encrypted_payload FROM connections WHERE id = ?").get(created.id) as any;
    expect(raw.settings_json).toBe('{"publicSetting":"visible"}');
    expect(raw.encrypted_payload).not.toContain(privateSetting);
    const listed = await server.inject({ method: "GET", url: "/api/connections" });
    expect(listed.body).not.toContain(privateSetting);
    expect(listed.body).not.toContain("privateSetting");

    const scenario = runtime.service.create({ name: "Secret output", blueprint: actionBlueprint("secret-settings-test", "show", {}, created.id) });
    const result = await runtime.service.run(scenario.id, {});
    expect(JSON.stringify(result)).not.toContain(privateSetting);
    expect(JSON.stringify(result)).toContain("[REDACTED]");
    const persisted = JSON.stringify(runtime.database.db.prepare("SELECT * FROM executions WHERE scenario_id = ?").get(scenario.id));
    expect(persisted).not.toContain(privateSetting);

    const renamed = runtime.connections.update(created.id, { expectedRevision: 1, name: "Secret settings renamed", settings: { publicSetting: "changed" } });
    expect(renamed.revision).toBe(2);
    expect(runtime.connectionRepository.resolve(created.id).settings).toEqual({ publicSetting: "changed", privateSetting });
  });

  it("rejects credential-like HTTP parameters before they can enter scenario versions or exports", () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 25) });
    try {
      const cases = [
        { method: "GET", url: "http://127.0.0.1/", headers: { Authorization: "Bearer BLUEPRINT_SECRET_9911" } },
        { method: "GET", url: "http://127.0.0.1/", headers: { "X-Shopify-Access-Token": "BLUEPRINT_SECRET_9911" } },
        { method: "GET", url: "http://127.0.0.1/", headers: { XShopifyAccessToken: "BLUEPRINT_SECRET_9911" } },
        { method: "GET", url: "http://127.0.0.1/", headers: { "X-ApiKey": "BLUEPRINT_SECRET_9911" } },
        { method: "GET", url: "http://127.0.0.1/", headers: { ShopifyAccessToken: "BLUEPRINT_SECRET_9911" } },
        { method: "GET", url: "http://127.0.0.1/", headers: { "X-Goog-Api-Key": "BLUEPRINT_SECRET_9911" } },
        { method: "GET", url: "http://127.0.0.1/?api_key=BLUEPRINT_SECRET_9911" },
        { method: "GET", url: "http://127.0.0.1/", query: { token: "BLUEPRINT_SECRET_9911" } },
        { method: "POST", url: "http://127.0.0.1/", body: { password: "BLUEPRINT_SECRET_9911" }, bodyMode: "json" },
        { method: "POST", url: "http://127.0.0.1/", body: { nested: { client_secret: "BLUEPRINT_SECRET_9911" } }, bodyMode: "json" },
        { method: "POST", url: "http://127.0.0.1/", body: [{ password: "BLUEPRINT_SECRET_9911" }], bodyMode: "json" },
        { method: "POST", url: "http://127.0.0.1/", body: "client_secret=BLUEPRINT_SECRET_9911", bodyMode: "text" },
        { method: "POST", url: "http://127.0.0.1/", body: '{"password":"BLUEPRINT_SECRET_9911"}', bodyMode: "text" },
        { method: "GET", url: "http://user:BLUEPRINT_SECRET_9911@127.0.0.1/" },
      ];
      for (const [index, parameters] of cases.entries()) {
        expect(() => runtime.service.create({ name: `secret-${index}`, blueprint: actionBlueprint("http", "request", parameters) })).toThrow(/vault connection/);
      }
      expect(() => runtime.service.create({
        name: "webhook-url-secret",
        blueprint: actionBlueprint("webhooks", "send", {
          url: "http://127.0.0.1/hook?api_key=WEBHOOK_SECRET_SENTINEL",
          payload: { ok: true },
        }),
      })).toThrow(/vault connection/);
      expect(() => runtime.service.create({
        name: "webhook-body-secret",
        blueprint: actionBlueprint("webhooks", "send", {
          url: "http://127.0.0.1/hook",
          payload: { nested: { client_secret: "WEBHOOK_BODY_SECRET_SENTINEL" } },
        }),
      })).toThrow(/vault connection/);
      const boti = runtime.connections.create({
        name: "BOTI safe auth",
        appId: "boti",
        authType: "bearer",
        credentials: { token: "safe-boti-token" },
      });
      expect(() => runtime.service.create({
        name: "boti-path-secret",
        blueprint: actionBlueprint("boti", "request", {
          baseUrl: "http://127.0.0.1",
          path: "messages?access_token=BOTI_PATH_SECRET_SENTINEL",
          body: { ok: true },
        }, boti.id),
      })).toThrow(/vault connection/);
      expect(runtime.service.list()).toHaveLength(0);
      expect(() => runtime.connections.create({ name: "Too short", appId: "http", authType: "apiKey", credentials: { name: "key", value: "xy", location: "query" } })).toThrow();
    } finally {
      runtime.database.close();
    }
  });

  it("enforces connection revision CAS over HTTP for PATCH and DELETE", async () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 21) });
    const server = buildServer(runtime.service, runtime.connections);
    closers.push(async () => { await server.close(); runtime.database.close(); });

    const create = await server.inject({
      method: "POST",
      url: "/api/connections",
      payload: { name: "CAS", appId: "http", authType: "bearer", credentials: { token: "CAS_SECRET" } },
    });
    expect(create.statusCode).toBe(201);
    const connection = create.json();
    expect(connection.revision).toBe(1);

    const updated = await server.inject({ method: "PATCH", url: `/api/connections/${connection.id}`, payload: { expectedRevision: 1, name: "CAS r2" } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().revision).toBe(2);
    expect(updated.body).not.toContain("CAS_SECRET");

    const stalePatch = await server.inject({ method: "PATCH", url: `/api/connections/${connection.id}`, payload: { expectedRevision: 1, name: "stale" } });
    expect(stalePatch.statusCode).toBe(409);
    const staleDelete = await server.inject({ method: "DELETE", url: `/api/connections/${connection.id}?expectedRevision=1` });
    expect(staleDelete.statusCode).toBe(409);
    const afterStale = await server.inject({ method: "GET", url: `/api/connections/${connection.id}` });
    expect(afterStale.statusCode).toBe(200);
    expect(afterStale.json()).toMatchObject({ id: connection.id, name: "CAS r2", revision: 2 });
    expect(afterStale.body).not.toContain("CAS_SECRET");
    expect(afterStale.body).not.toContain("credentials");
    expect(afterStale.body).not.toContain("encrypted_payload");
    expect(afterStale.body).not.toContain("ciphertext");
    const deleted = await server.inject({ method: "DELETE", url: `/api/connections/${connection.id}?expectedRevision=2` });
    expect(deleted.statusCode).toBe(204);
  });

  it("redacts raw and derived auth forms and keeps OAuth/custom-header secrets out of SQLite/WAL/SHM", async () => {
    const root = folder("makeian-secret-audit-");
    const dbPath = join(root, "vault.sqlite");
    const runtime = createRuntime({ databasePath: dbPath, masterKey: Buffer.alloc(32, 22) });
    const received: string[] = [];
    const http = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://local.test");
      const echo = JSON.stringify({
        url: request.url,
        authorization: request.headers.authorization,
        custom: request.headers["x-custom-secret"],
        cookie: request.headers.cookie,
        querySecret: url.searchParams.get("api_secret"),
      });
      received.push(echo);
      response.statusCode = 500;
      response.end(echo);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("HTTP audit server did not bind");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const values = {
      basicUser: "P3_BASIC_USER_E5",
      basicPassword: "P3_BASIC_PASSWORD_F6",
      custom: "P3_CUSTOM_HEADER_G7",
      cookieToken: "P3_COOKIE_H8",
      query: "P3 QUERY /+= I9",
      oauthClientSecret: "P3_OAUTH_CLIENT_SECRET_J0",
      oauthAccess: "P3_OAUTH_ACCESS_K1",
      oauthRefresh: "P3_OAUTH_REFRESH_L2",
    };
    const basic = runtime.connections.create({ name: "Basic audit", appId: "http", authType: "basic", credentials: { username: values.basicUser, password: values.basicPassword } });
    const custom = runtime.connections.create({ name: "Custom audit", appId: "http", authType: "customHeaders", credentials: { headers: { "X-Custom-Secret": values.custom, Cookie: `sid=${values.cookieToken}` } } });
    const query = runtime.connections.create({ name: "Query audit", appId: "http", authType: "apiKey", credentials: { name: "api_secret", value: values.query, location: "query" } });
    const oauth = runtime.connections.create({
      name: "OAuth audit",
      appId: "http",
      authType: "oauth2",
      credentials: { clientId: "local-client", clientSecret: values.oauthClientSecret, accessToken: values.oauthAccess, refreshToken: values.oauthRefresh, tokenType: "Bearer" },
    });

    for (const [name, connectionId] of [["basic", basic.id], ["custom", custom.id], ["query", query.id], ["oauth", oauth.id]] as const) {
      const scenario = runtime.service.create({ name, blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/fail`, responseType: "text" }, connectionId) });
      await expect(runtime.service.run(scenario.id, {})).rejects.toThrow("[REDACTED]");
    }
    expect(received).toHaveLength(4);
    expect(received[0]).toContain(`Basic ${Buffer.from(`${values.basicUser}:${values.basicPassword}`).toString("base64")}`);
    expect(received[1]).toContain(values.custom);
    expect(received[1]).toContain(values.cookieToken);
    expect(received[2]).toContain(values.query);
    expect(received[3]).toContain(`Bearer ${values.oauthAccess}`);

    const derived = [
      ...Object.values(values),
      Buffer.from(`${values.basicUser}:${values.basicPassword}`, "utf8").toString("base64"),
      `Basic ${Buffer.from(`${values.basicUser}:${values.basicPassword}`, "utf8").toString("base64")}`,
      `Bearer ${values.oauthAccess}`,
      encodeURIComponent(values.query),
      new URLSearchParams({ value: values.query }).toString().slice("value=".length),
      `sid=${values.cookieToken}`,
    ];
    const tableDump = JSON.stringify({
      connections: runtime.database.db.prepare("SELECT id, name, app_id, auth_type, settings_json, encrypted_payload FROM connections").all(),
      versions: runtime.database.db.prepare("SELECT blueprint_json FROM scenario_versions").all(),
      executions: runtime.database.db.prepare("SELECT input_json, output_json, error_json, steps_json FROM executions").all(),
    });
    for (const sentinel of derived) expect(tableDump).not.toContain(sentinel);

    for (const rawPath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (!existsSync(rawPath)) continue;
      const bytes = readFileSync(rawPath);
      for (const sentinel of derived) expect(bytes.includes(Buffer.from(sentinel, "utf8")), `${sentinel} leaked into ${rawPath}`).toBe(false);
    }
    runtime.database.close();
  });

  it("redacts URI-encoded, JSON-escaped and OAuth refresh representations independently", async () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 24) });
    runtime.registry.register(defineApp({
      manifest: {
        id: "derived-redaction-test",
        name: "Derived redaction test",
        version: "1",
        auth: [{ type: "apiKey" }, { type: "bearer" }, { type: "oauth2" }],
        modules: [{
          id: "leak",
          name: "Leak representation",
          kind: "action",
          connection: "required",
          connectionAuth: ["apiKey", "bearer", "oauth2"],
          input: [{ name: "mode", label: "Mode", type: "string" }],
        }],
      },
      modules: {
        leak: defineModule({
          id: "leak",
          name: "Leak representation",
          kind: "action",
          connection: "required",
          connectionAuth: ["apiKey", "bearer", "oauth2"],
        }, ({ connection, parameters }) => {
          if (!connection) throw new Error("missing test connection");
          const mode = String(parameters.mode ?? "");
          if (mode === "uri") throw new Error(encodeURIComponent(String(connection.credentials.value ?? "")));
          if (mode === "json") throw new Error(JSON.stringify(String(connection.credentials.token ?? "")).slice(1, -1));
          if (mode === "refresh") throw new Error(String(connection.credentials.refreshToken ?? ""));
          throw new Error("unknown derived-redaction mode");
        }),
      },
    }));

    const uriRaw = "P4 URI /+= 7";
    const uriDerived = "P4%20URI%20%2F%2B%3D%207";
    const jsonRaw = 'P4_JSON_"SLASH\\_8';
    const jsonDerived = 'P4_JSON_\\"SLASH\\\\_8';
    const refreshRaw = "P4_OAUTH_REFRESH_ONLY_9";
    const uriConnection = runtime.connections.create({
      name: "URI derived",
      appId: "derived-redaction-test",
      authType: "apiKey",
      credentials: { name: "X-Test", value: uriRaw, location: "header" },
    });
    const jsonConnection = runtime.connections.create({
      name: "JSON derived",
      appId: "derived-redaction-test",
      authType: "bearer",
      credentials: { token: jsonRaw },
    });
    const refreshConnection = runtime.connections.create({
      name: "Refresh derived",
      appId: "derived-redaction-test",
      authType: "oauth2",
      credentials: { accessToken: "P4_OAUTH_ACCESS_SEPARATE", refreshToken: refreshRaw, tokenType: "Bearer" },
    });

    for (const item of [
      { mode: "uri", connectionId: uriConnection.id, derived: uriDerived },
      { mode: "json", connectionId: jsonConnection.id, derived: jsonDerived },
      { mode: "refresh", connectionId: refreshConnection.id, derived: refreshRaw },
    ]) {
      const scenario = runtime.service.create({
        name: `Derived redaction ${item.mode}`,
        blueprint: actionBlueprint("derived-redaction-test", "leak", { mode: item.mode }, item.connectionId),
      });
      const failure = await runtime.service.run(scenario.id, {}).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      const message = failure instanceof Error ? failure.message : String(failure);
      expect(message).toContain("[REDACTED]");
      expect(message).not.toContain(item.derived);
      const row = runtime.database.db.prepare("SELECT status, error_json FROM executions WHERE scenario_id = ?").get(scenario.id) as any;
      expect(row.status).toBe("error");
      expect(row.error_json).toContain("[REDACTED]");
      expect(row.error_json).not.toContain(item.derived);
    }
    runtime.database.close();
  });

  it("records SMTP auth rejection and invalid SQL as errors without false success or leaked password", async () => {
    const smtpPassword = "P3_SMTP_REJECT_M3";
    const smtp = new SMTPServer({
      secure: false,
      disabledCommands: ["STARTTLS"],
      authOptional: false,
      onAuth(auth, _session, callback) {
        callback(new Error(`Rejected credential ${String(auth.password ?? "")}`));
      },
    });
    await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => smtp.close(() => resolve())));
    const address = smtp.server.address();
    if (!address || typeof address === "string") throw new Error("SMTP reject server did not bind");

    const root = folder("makeian-errors-");
    const runtime = createRuntime({ databasePath: join(root, "errors.sqlite"), masterKey: Buffer.alloc(32, 23) });
    const smtpConnection = runtime.connections.create({
      name: "Reject SMTP", appId: "smtp", authType: "basic",
      settings: { host: "127.0.0.1", port: address.port, secure: false, from: "from@local.test" },
      credentials: { username: "reject-user", password: smtpPassword },
    });
    const smtpSecrets = runtime.connectionRepository.resolve(smtpConnection.id).secretValues;
    expect(smtpSecrets).toContain(Buffer.from(smtpPassword, "utf8").toString("base64"));
    expect(smtpSecrets).toContain(Buffer.from(`\0reject-user\0${smtpPassword}`, "utf8").toString("base64"));
    const smtpScenario = runtime.service.create({ name: "SMTP reject", blueprint: actionBlueprint("smtp", "send", { to: "to@local.test", subject: "Reject", text: "x" }, smtpConnection.id) });
    await expect(runtime.service.run(smtpScenario.id, {})).rejects.toThrow(/Module a2 \(#2, smtp\.send\) failed:.*(?:\[REDACTED\]|authentication|credential|535)/i);
    const smtpRow = runtime.database.db.prepare("SELECT status, error_json FROM executions WHERE scenario_id = ?").get(smtpScenario.id) as any;
    expect(smtpRow.status).toBe("error");
    expect(smtpRow.error_json).not.toContain(smtpPassword);
    expect(smtpRow.error_json).toContain("Module a2 (#2, smtp.send) failed");

    const sqlitePath = join(root, "target.sqlite");
    const dbConnection = runtime.connections.create({ name: "SQLite bad", appId: "database", authType: "none", settings: { driver: "sqlite", filename: sqlitePath }, credentials: {} });
    const badSql = runtime.service.create({ name: "Bad SQL", blueprint: actionBlueprint("database", "query", { sql: "THIS IS NOT SQL", params: [], mode: "all" }, dbConnection.id) });
    await expect(runtime.service.run(badSql.id, {})).rejects.toThrow(/Module a2 \(#2, database\.query\) failed:/);
    const sqlRow = runtime.database.db.prepare("SELECT status, output_json, error_json FROM executions WHERE scenario_id = ?").get(badSql.id) as any;
    expect(sqlRow.status).toBe("error");
    expect(sqlRow.output_json).toBeNull();
    expect(sqlRow.error_json).toBeTruthy();
    expect(sqlRow.error_json).toContain("Module a2 (#2, database.query) failed");
    runtime.database.close();
  });

  it("migrates a closed Phase 2 database into Phase 3 without changing scenario state or execution history", () => {
    const root = folder("makeian-phase2-to-phase3-");
    const dbPath = join(root, "phase2.sqlite");
    const legacy = new (require("node:sqlite").DatabaseSync)(dbPath) as import("node:sqlite").DatabaseSync;
    const blueprint = basicBlueprint();
    const now = new Date().toISOString();
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE scenarios (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        current_version INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE scenario_versions (
        id TEXT PRIMARY KEY,
        scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        blueprint_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(scenario_id, version)
      );
      CREATE TABLE executions (
        id TEXT PRIMARY KEY,
        scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
        scenario_version INTEGER NOT NULL,
        status TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        input_json TEXT NOT NULL,
        output_json TEXT,
        error_json TEXT,
        steps_json TEXT,
        operations INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL
      );
    `);
    legacy.prepare("INSERT INTO scenarios VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("phase2-scenario", "Phase 2 kept", 1, 2, 5, now, now);
    for (let version = 1; version <= 2; version += 1) {
      const versionBlueprint = structuredClone(blueprint);
      versionBlueprint.name = `Phase2 v${version}`;
      legacy.prepare("INSERT INTO scenario_versions VALUES (?, ?, ?, ?, ?)")
        .run(`phase2-v${version}`, "phase2-scenario", version, JSON.stringify(versionBlueprint), now);
    }
    legacy.prepare(`INSERT INTO executions
      (id, scenario_id, scenario_version, status, trigger_type, input_json, output_json, error_json, steps_json, operations, started_at, finished_at, duration_ms)
      VALUES (?, ?, ?, 'success', 'manual', ?, ?, NULL, ?, ?, ?, ?, ?)`)
      .run("phase2-execution", "phase2-scenario", 2, "{}", "[]", "[]", 3, now, now, 4);
    legacy.close();

    let runtime = createRuntime({ databasePath: dbPath, masterKey: Buffer.alloc(32, 26) });
    let scenario = runtime.service.get("phase2-scenario");
    expect(scenario).toMatchObject({ name: "Phase 2 kept", active: true, currentVersion: 2, revision: 5 });
    expect(runtime.service.listVersions(scenario.id).map((version) => version.version)).toEqual([2, 1]);
    expect(runtime.database.db.prepare("SELECT status, scenario_version FROM executions WHERE id = ?").get("phase2-execution")).toMatchObject({ status: "success", scenario_version: 2 });
    expect(runtime.database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'connections'").all()).toHaveLength(1);
    expect(runtime.database.db.prepare("PRAGMA table_info(connections)").all().filter((column) => (column as { name: string }).name === "revision")).toHaveLength(1);
    runtime.database.close();

    runtime = createRuntime({ databasePath: dbPath, masterKey: Buffer.alloc(32, 26) });
    scenario = runtime.service.get("phase2-scenario");
    expect(scenario).toMatchObject({ currentVersion: 2, revision: 5 });
    expect(runtime.service.listVersions(scenario.id).map((version) => version.version)).toEqual([2, 1]);
    expect(runtime.database.db.prepare("SELECT COUNT(*) AS count FROM executions").get()).toMatchObject({ count: 1 });
    expect(runtime.database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'connections'").all()).toHaveLength(1);
    runtime.database.close();
  });
});
