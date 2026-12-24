import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SMTPServer } from "smtp-server";
import { AppRegistry, AppRegistryError } from "../src/apps/registry";
import { AppLoadError, loadSingleApp } from "../src/apps/loader";
import { defineApp, defineModule } from "../src/apps/sdk";
import { executeBlueprint, ModuleExecutionError } from "../src/engine/execute";
import { createRuntime } from "../src/runtime";
import { buildServer } from "../src/server/app";
import { basicBlueprint, triggerInput } from "./helpers";
import type { Blueprint } from "../src/domain/blueprint";

const folders: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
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
    {
      id: "action-2",
      number: 2,
      app,
      module,
      kind: "action",
      enabled: true,
      parameters,
      ...(connectionId ? { connectionId } : {}),
    },
  ];
  blueprint.connections = [{ id: "edge-1", from: blueprint.modules[0].id, to: "action-2" }];
  return blueprint;
}

async function listenHttp(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

describe("Phase 3 app SDK, vault and connectors", () => {
  it("loads JSON, YAML and TS apps through one validated runtime definition", () => {
    const dir = folder("makeian-loader-");
    const base = {
      id: "json-app",
      name: "JSON App",
      version: "1.0.0",
      auth: { type: "none" },
      modules: [{
        id: "ping", name: "Ping", kind: "action", input: [{ name: "url", label: "URL", type: "string", required: true }],
        http: { method: "GET", url: "{+url}", responseType: "json" },
      }],
    };
    const jsonPath = join(dir, "json-app.app.json");
    writeFileSync(jsonPath, JSON.stringify(base));
    expect(loadSingleApp(jsonPath).manifest).toMatchObject({ id: "json-app", modules: [{ id: "ping" }] });

    const yamlPath = join(dir, "yaml-app.app.yaml");
    writeFileSync(yamlPath, `id: yaml-app\nname: YAML App\nversion: 1.0.0\nauth: { type: none }\nmodules:\n  - id: ping\n    name: Ping\n    kind: action\n    http: { method: GET, url: 'http://127.0.0.1/' }\n`);
    expect(loadSingleApp(yamlPath).manifest.id).toBe("yaml-app");

    const tsPath = join(dir, "ts-app.app.ts");
    writeFileSync(tsPath, `const app: any = { manifest: { id: 'ts-app', name: 'TS App', version: '1.0.0', auth: { type: 'none' }, modules: [{ id: 'ping', name: 'Ping', kind: 'action' }] }, modules: { ping: { manifest: { id: 'ping', name: 'Ping', kind: 'action' }, execute: () => ({ bundles: [{ ok: true }] }) } } }; export default app;`);
    expect(loadSingleApp(tsPath).manifest.id).toBe("ts-app");

    const badPath = join(dir, "bad.app.json");
    writeFileSync(badPath, JSON.stringify({ id: "BAD ID", modules: [] }));
    expect(() => loadSingleApp(badPath)).toThrow(AppLoadError);

    const registry = new AppRegistry();
    const loaded = loadSingleApp(jsonPath);
    registry.register(loaded);
    expect(() => registry.register(loaded)).toThrow(AppRegistryError);

    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 31) });
    expect(runtime.registry.manifests().map((app) => app.id).sort()).toEqual([
      "boti", "core", "database", "gemini", "gmail", "google-sheets", "http", "shopify", "smtp", "webhooks", "whatsapp-business",
    ].sort());
    expect(runtime.registry.manifest("gmail").modules.map((module) => module.id)).toEqual(["search_messages", "get_message", "send_raw"]);
    expect(runtime.registry.manifest("google-sheets").modules.map((module) => module.id)).toEqual(["get_values", "append_values", "update_values"]);
    runtime.database.close();
  });

  it("executes equivalent JSON/YAML declarative apps canonically while TS remains the only custom handler escape hatch", async () => {
    const dir = folder("makeian-canonical-formats-");
    const requests: Array<{ format: string | null; value: string | null }> = [];
    const baseUrl = await listenHttp((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const observed = { format: url.searchParams.get("format"), value: url.searchParams.get("value") };
      requests.push(observed);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ canonical: true, ...observed }));
    });
    const escapeKey = "__makeianDeclarativeEscape";
    delete (globalThis as Record<string, unknown>)[escapeKey];
    const moduleManifest = {
      id: "ping",
      name: "Canonical ping",
      kind: "action",
      input: [
        { name: "format", label: "Format", type: "string", required: true },
        { name: "value", label: "Value", type: "string", required: true },
      ],
      output: [
        { name: "status", label: "Status", type: "number" },
        { name: "body", label: "Body", type: "object" },
      ],
    } as const;
    const declarativeHttp = {
      method: "GET",
      url: `${baseUrl}/canonical`,
      query: { format: "format", value: "value" },
      responseType: "json",
    } as const;

    const jsonPath = join(dir, "canonical-json.app.json");
    writeFileSync(jsonPath, JSON.stringify({
      id: "canonical-json",
      name: "Canonical JSON",
      version: "1",
      auth: { type: "none" },
      handler: `globalThis.${escapeKey} = 'json'`,
      modules: [{ ...moduleManifest, handler: `globalThis.${escapeKey} = 'json-module'`, http: declarativeHttp }],
    }));
    const yamlPath = join(dir, "canonical-yaml.app.yaml");
    writeFileSync(yamlPath, [
      "id: canonical-yaml",
      "name: Canonical YAML",
      "version: '1'",
      "auth: { type: none }",
      `handler: \"globalThis.${escapeKey} = 'yaml'\"`,
      "modules:",
      "  - id: ping",
      "    name: Canonical ping",
      "    kind: action",
      `    handler: \"globalThis.${escapeKey} = 'yaml-module'\"`,
      "    input:",
      "      - { name: format, label: Format, type: string, required: true }",
      "      - { name: value, label: Value, type: string, required: true }",
      "    output:",
      "      - { name: status, label: Status, type: number }",
      "      - { name: body, label: Body, type: object }",
      "    http:",
      "      method: GET",
      `      url: ${baseUrl}/canonical`,
      "      query: { format: format, value: value }",
      "      responseType: json",
      "",
    ].join("\n"));
    const tsPath = join(dir, "canonical-ts.app.ts");
    writeFileSync(tsPath, `
const moduleManifest = ${JSON.stringify(moduleManifest)};
export default {
  manifest: { id: 'canonical-ts', name: 'Canonical TS', version: '1', auth: { type: 'none' }, modules: [moduleManifest] },
  modules: {
    ping: {
      manifest: { id: 'ping', name: 'Canonical ping', kind: 'action' },
      execute: ({ parameters }: any) => {
        (globalThis as any).${escapeKey} = 'ts';
        return { bundles: [{ status: 200, body: { canonical: true, format: parameters.format, value: parameters.value } }] };
      },
    },
  },
};
`);

    const jsonApp = loadSingleApp(jsonPath);
    const yamlApp = loadSingleApp(yamlPath);
    const tsApp = loadSingleApp(tsPath);
    expect(jsonApp.manifest.modules[0]).toEqual(yamlApp.manifest.modules[0]);
    expect(jsonApp.manifest.modules[0]).toEqual(tsApp.manifest.modules[0]);
    expect((globalThis as Record<string, unknown>)[escapeKey]).toBeUndefined();

    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 32) });
    try {
      runtime.registry.register(jsonApp);
      runtime.registry.register(yamlApp);
      runtime.registry.register(tsApp);

      const jsonScenario = runtime.service.create({ name: "Canonical JSON", blueprint: actionBlueprint("canonical-json", "ping", { format: "json", value: "one" }) });
      const yamlScenario = runtime.service.create({ name: "Canonical YAML", blueprint: actionBlueprint("canonical-yaml", "ping", { format: "yaml", value: "two" }) });
      const tsScenario = runtime.service.create({ name: "Canonical TS", blueprint: actionBlueprint("canonical-ts", "ping", { format: "ts", value: "three" }) });

      const jsonResult = await runtime.service.run(jsonScenario.id, {});
      expect(jsonResult.outputBundles[0]).toMatchObject({ status: 200, body: { canonical: true, format: "json", value: "one" } });
      expect(requests.at(-1)).toEqual({ format: "json", value: "one" });
      expect((globalThis as Record<string, unknown>)[escapeKey]).toBeUndefined();

      const yamlResult = await runtime.service.run(yamlScenario.id, {});
      expect(yamlResult.outputBundles[0]).toMatchObject({ status: 200, body: { canonical: true, format: "yaml", value: "two" } });
      expect(requests.at(-1)).toEqual({ format: "yaml", value: "two" });
      expect((globalThis as Record<string, unknown>)[escapeKey]).toBeUndefined();

      const tsResult = await runtime.service.run(tsScenario.id, {});
      expect(tsResult.outputBundles).toEqual([{ status: 200, body: { canonical: true, format: "ts", value: "three" } }]);
      expect((globalThis as Record<string, unknown>)[escapeKey]).toBe("ts");
    } finally {
      runtime.database.close();
      delete (globalThis as Record<string, unknown>)[escapeKey];
    }
  });

  it("encrypts connection secrets at rest, keeps API responses clean, and survives restart only with the same key", async () => {
    const dir = folder("makeian-vault-");
    const dbPath = join(dir, "makeian.sqlite");
    const key = Buffer.alloc(32, 7);
    const secret = "ULTRA_SECRET_API_KEY_93210";
    let runtime = createRuntime({ databasePath: dbPath, masterKey: key });
    const server = buildServer(runtime.service, runtime.connections);
    closers.push(async () => { await server.close(); });
    const created = runtime.connections.create({
      name: "HTTP key",
      appId: "http",
      authType: "apiKey",
      credentials: { name: "X-Test-Key", value: secret, location: "header" },
    });
    expect(created).toMatchObject({ appId: "http", authType: "apiKey", revision: 1 });
    expect(JSON.stringify(created)).not.toContain(secret);
    const raw = runtime.database.db.prepare("SELECT encrypted_payload, settings_json FROM connections WHERE id = ?").get(created.id) as any;
    expect(raw.encrypted_payload).not.toContain(secret);
    expect(raw.settings_json).not.toContain(secret);

    const listResponse = await server.inject({ method: "GET", url: "/api/connections" });
    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.body).not.toContain(secret);
    expect(listResponse.body).not.toContain("encrypted_payload");
    const rawFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter(existsSync);
    for (const rawPath of rawFiles) {
      expect(readFileSync(rawPath).includes(Buffer.from(secret, "utf8"))).toBe(false);
    }

    const renamed = runtime.connections.update(created.id, { expectedRevision: 1, name: "HTTP key renamed" });
    expect(renamed.revision).toBe(2);
    expect(runtime.connectionRepository.resolve(created.id).credentials.value).toBe(secret);
    expect(() => runtime.connections.update(created.id, { expectedRevision: 1, name: "stale" })).toThrow("expected r1, current is r2");

    await server.close();
    closers.pop();
    runtime.database.close();
    runtime = createRuntime({ databasePath: dbPath, masterKey: key });
    expect(runtime.connectionRepository.resolve(created.id).credentials.value).toBe(secret);
    runtime.database.close();

    expect(() => createRuntime({ databasePath: dbPath, masterKey: Buffer.alloc(32, 9) })).toThrow("could not be decrypted");

    const corrupt = createRuntime({ databasePath: dbPath, masterKey: key });
    const stored = corrupt.database.db.prepare("SELECT encrypted_payload FROM connections WHERE id = ?").get(created.id) as any;
    const originalEncryptedPayload = stored.encrypted_payload as string;
    const payload = JSON.parse(stored.encrypted_payload);
    payload.tag = `${payload.tag.slice(0, -2)}AA`;
    corrupt.database.db.prepare("UPDATE connections SET encrypted_payload = ? WHERE id = ?").run(JSON.stringify(payload), created.id);
    expect(() => corrupt.connectionRepository.resolve(created.id)).toThrow("could not be decrypted");
    corrupt.database.close();

    const restore = new DatabaseSync(dbPath);
    restore.prepare("UPDATE connections SET encrypted_payload = ? WHERE id = ?").run(originalEncryptedPayload, created.id);
    const ciphertextPayload = JSON.parse(originalEncryptedPayload);
    ciphertextPayload.ciphertext = `${ciphertextPayload.ciphertext[0] === "A" ? "B" : "A"}${ciphertextPayload.ciphertext.slice(1)}`;
    restore.prepare("UPDATE connections SET encrypted_payload = ? WHERE id = ?").run(JSON.stringify(ciphertextPayload), created.id);
    restore.close();
    expect(() => createRuntime({ databasePath: dbPath, masterKey: key })).toThrow("could not be decrypted");

    const bytes = readFileSync(dbPath);
    expect(bytes.includes(Buffer.from(secret, "utf8"))).toBe(false);
  });

  it("fails explicitly when a generated master key file is lost while encrypted connections exist", () => {
    const dir = folder("makeian-keyfile-");
    const dbPath = join(dir, "makeian.sqlite");
    const keyPath = join(dir, "vault-master.key");
    const invalidKeyPath = join(dir, "truncated-master.key");
    const first = createRuntime({ databasePath: dbPath, masterKeyPath: keyPath });
    first.connections.create({ name: "Bearer", appId: "http", authType: "bearer", credentials: { token: "KEYFILE_SECRET" } });
    first.database.close();
    expect(existsSync(keyPath)).toBe(true);

    writeFileSync(invalidKeyPath, "truncated-key\n");
    expect(() => createRuntime({ databasePath: dbPath, masterKeyPath: invalidKeyPath })).toThrow(/Invalid master key file/);
    expect(readFileSync(invalidKeyPath, "utf8")).toBe("truncated-key\n");

    unlinkSync(keyPath);
    expect(() => createRuntime({ databasePath: dbPath, masterKeyPath: keyPath })).toThrow("missing but encrypted connections already exist");
    expect(existsSync(keyPath)).toBe(false);
  });

  it("executes authenticated HTTP with mappings, feeds downstream modules, redacts secrets, and handles failures", async () => {
    const requests: Array<{ auth?: string; apiKey?: string; body: string }> = [];
    const baseUrl = await listenHttp(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ auth: request.headers.authorization, apiKey: request.headers["x-test-key"] as string | undefined, body });
      if (request.url === "/fail") {
        response.statusCode = 500;
        response.end(`server echoed ${request.headers["x-test-key"] ?? ""}`);
        return;
      }
      if (request.url === "/client-fail") {
        response.statusCode = 401;
        response.end(`unauthorized ${request.headers["x-test-key"] ?? ""}`);
        return;
      }
      if (request.url === "/bad-json") {
        response.setHeader("content-type", "text/plain");
        response.end("not-json");
        return;
      }
      if (request.url === "/drop") {
        request.socket.destroy();
        return;
      }
      if (request.url === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ received: body ? JSON.parse(body) : null }));
    });
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 1) });
    const secret = "VAULT_SENTINEL_ABC123";
    const connection = runtime.connections.create({
      name: "Local HTTP",
      appId: "http",
      authType: "apiKey",
      credentials: { name: "X-Test-Key", value: secret, location: "header" },
    });
    const blueprint = basicBlueprint();
    blueprint.modules[1] = {
      id: "http-2", number: 2, app: "http", module: "request", kind: "action", enabled: true, connectionId: connection.id,
      parameters: { method: "POST", url: `${baseUrl}/echo`, body: { name: "{{1.customer.name}}" }, bodyMode: "json", responseType: "json", timeoutMs: 1000 },
    };
    blueprint.modules[2].parameters = { echoed: "{{2.body.received.name}}" };
    blueprint.connections = [{ id: "h1", from: blueprint.modules[0].id, to: "http-2" }, { id: "h2", from: "http-2", to: blueprint.modules[2].id }];
    const scenario = runtime.service.create({ name: "HTTP chain", blueprint });
    const result = await runtime.service.run(scenario.id, triggerInput, 1);
    expect(requests[0].apiKey).toBe(secret);
    expect(JSON.parse(requests[0].body)).toEqual({ name: "Ian" });
    expect(result.outputBundles[0]).toMatchObject({ echoed: "Ian" });
    expect(JSON.stringify(result)).not.toContain(secret);
    const persisted = runtime.database.db.prepare("SELECT input_json, output_json, steps_json, error_json FROM executions WHERE scenario_id = ?").get(scenario.id) as any;
    expect(JSON.stringify(persisted)).not.toContain(secret);
    expect(JSON.stringify(runtime.service.exportBlueprint(scenario.id))).not.toContain(secret);
    expect(JSON.stringify(runtime.service.get(scenario.id))).not.toContain(secret);

    const failingBlueprint = actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/fail`, responseType: "text" }, connection.id);
    const failing = runtime.service.create({ name: "HTTP fail", blueprint: failingBlueprint });
    await expect(runtime.service.run(failing.id, {})).rejects.toThrow(/Module action-2 \(#2, http\.request\) failed:.*\[REDACTED\]/);
    const failedRow = runtime.database.db.prepare("SELECT error_json FROM executions WHERE scenario_id = ?").get(failing.id) as any;
    expect(failedRow.error_json).not.toContain(secret);
    expect(failedRow.error_json).toContain("[REDACTED]");
    expect(failedRow.error_json).toContain("Module action-2 (#2, http.request) failed");

    const clientFailure = runtime.service.create({ name: "HTTP 401", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/client-fail`, responseType: "text" }, connection.id) });
    await expect(runtime.service.run(clientFailure.id, {})).rejects.toThrow(/HTTP 401.*\[REDACTED\]/);

    const badJson = runtime.service.create({ name: "Bad JSON", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/bad-json`, responseType: "json" }, connection.id) });
    await expect(runtime.service.run(badJson.id, {})).rejects.toThrow(/Module action-2 \(#2, http\.request\) failed:.*not valid JSON/);

    const timeout = runtime.service.create({ name: "Timeout", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/slow`, responseType: "json", timeoutMs: 30 }, connection.id) });
    await expect(runtime.service.run(timeout.id, {})).rejects.toThrow(/Module action-2 \(#2, http\.request\) failed:.*timed out/);

    const dropped = runtime.service.create({ name: "Dropped socket", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/drop`, responseType: "text" }, connection.id) });
    await expect(runtime.service.run(dropped.id, {})).rejects.toThrow(/Module action-2 \(#2, http\.request\) failed:/);
    const droppedRow = runtime.database.db.prepare("SELECT status, error_json FROM executions WHERE scenario_id = ?").get(dropped.id) as any;
    expect(droppedRow.status).toBe("error");
    expect(droppedRow.error_json).toContain("Module action-2 (#2, http.request) failed");

    const refusedProbe = createServer();
    await new Promise<void>((resolve) => refusedProbe.listen(0, "127.0.0.1", resolve));
    const refusedAddress = refusedProbe.address();
    if (!refusedAddress || typeof refusedAddress === "string") throw new Error("Refused-port probe did not bind");
    const refusedUrl = `http://127.0.0.1:${refusedAddress.port}/refused`;
    await new Promise<void>((resolve) => refusedProbe.close(() => resolve()));
    const refused = runtime.service.create({ name: "Connection refused", blueprint: actionBlueprint("http", "request", { method: "GET", url: refusedUrl, responseType: "text", timeoutMs: 500 }, connection.id) });
    await expect(runtime.service.run(refused.id, {})).rejects.toThrow(/Module action-2 \(#2, http\.request\) failed:/);
    const refusedRow = runtime.database.db.prepare("SELECT status, error_json FROM executions WHERE scenario_id = ?").get(refused.id) as any;
    expect(refusedRow.status).toBe("error");
    expect(refusedRow.error_json).toContain("Module action-2 (#2, http.request) failed");

    const bearer = runtime.connections.create({ name: "Bearer", appId: "http", authType: "bearer", credentials: { token: "BEARER_SECRET_X" } });
    const bearerScenario = runtime.service.create({ name: "Bearer", blueprint: actionBlueprint("http", "request", { method: "POST", url: `${baseUrl}/echo`, body: { mode: "bearer" }, responseType: "json" }, bearer.id) });
    await runtime.service.run(bearerScenario.id, {});
    expect(requests.at(-1)?.auth).toBe("Bearer BEARER_SECRET_X");

    const basic = runtime.connections.create({ name: "Basic", appId: "http", authType: "basic", credentials: { username: "ian", password: "BASIC_SECRET_Y" } });
    const basicScenario = runtime.service.create({ name: "Basic", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/echo`, responseType: "json" }, basic.id) });
    await runtime.service.run(basicScenario.id, {});
    expect(requests.at(-1)?.auth).toBe(`Basic ${Buffer.from("ian:BASIC_SECRET_Y").toString("base64")}`);

    const custom = runtime.connections.create({ name: "Custom", appId: "http", authType: "customHeaders", credentials: { headers: { "X-Test-Key": "CUSTOM_SECRET_Z" } } });
    const customScenario = runtime.service.create({ name: "Custom", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/echo`, responseType: "json" }, custom.id) });
    await runtime.service.run(customScenario.id, {});
    expect(requests.at(-1)?.apiKey).toBe("CUSTOM_SECRET_Z");

    const queryKey = runtime.connections.create({ name: "Query key", appId: "http", authType: "apiKey", credentials: { name: "key", value: "QUERY_SECRET", location: "query" } });
    const queryScenario = runtime.service.create({ name: "Query", blueprint: actionBlueprint("http", "request", { method: "GET", url: `${baseUrl}/echo`, responseType: "json" }, queryKey.id) });
    await runtime.service.run(queryScenario.id, {});
    runtime.database.close();
  });

  it("associates ModuleExecutionError metadata with the exact failing blueprint module", async () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 25) });
    runtime.registry.register(defineApp({
      manifest: {
        id: "error-metadata-test",
        name: "Error metadata test",
        version: "1",
        auth: { type: "none" },
        modules: [{ id: "explode", name: "Explode", kind: "action" }],
      },
      modules: {
        explode: defineModule({ id: "explode", name: "Explode", kind: "action" }, () => {
          throw new Error("metadata sentinel");
        }),
      },
    }));
    const failure = await executeBlueprint({
      blueprint: actionBlueprint("error-metadata-test", "explode", {}),
      registry: runtime.registry,
      triggerPayload: {},
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ModuleExecutionError);
    if (!(failure instanceof ModuleExecutionError)) throw failure;
    expect(failure).toMatchObject({
      moduleId: "action-2",
      moduleNumber: 2,
      appId: "error-metadata-test",
      moduleName: "explode",
    });
    expect(failure.message).toContain("Module action-2 (#2, error-metadata-test.explode) failed: metadata sentinel");
    runtime.database.close();
  });

  it("rejects missing, deleted, wrong-app and incompatible connections before execution", async () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 2) });
    const gmail = actionBlueprint("gmail", "get_message", { userId: "me", messageId: "1", format: "full" });
    expect(() => runtime.service.create({ name: "Missing", blueprint: gmail })).toThrow("requires a connection");

    const nonexistent = actionBlueprint("http", "request", { method: "GET", url: "http://127.0.0.1/", responseType: "text" }, "00000000-0000-0000-0000-000000000000");
    expect(() => runtime.service.create({ name: "Nonexistent connection", blueprint: nonexistent })).toThrow("was not found");

    const httpConnection = runtime.connections.create({ name: "HTTP bearer", appId: "http", authType: "bearer", credentials: { token: "secret-token" } });
    gmail.modules[1].connectionId = httpConnection.id;
    expect(() => runtime.service.create({ name: "Wrong app", blueprint: gmail })).toThrow("belongs to app http, not gmail");

    const unknown = actionBlueprint("core", "does-not-exist", {});
    expect(() => runtime.service.create({ name: "Unknown module", blueprint: unknown })).toThrow("does-not-exist");

    runtime.registry.register(defineApp({
      manifest: {
        id: "auth-test",
        name: "Auth Test",
        version: "1",
        auth: [{ type: "bearer" }, { type: "basic" }],
        modules: [{ id: "only-bearer", name: "Only bearer", kind: "action", connection: "required", connectionAuth: ["bearer"] }],
      },
      modules: {
        "only-bearer": defineModule({ id: "only-bearer", name: "Only bearer", kind: "action", connection: "required", connectionAuth: ["bearer"] }, () => ({ bundles: [{ ok: true }] })),
      },
    }));
    const basicOnlyWrong = runtime.connections.create({ name: "Wrong scheme", appId: "auth-test", authType: "basic", credentials: { username: "u", password: "pass" } });
    const incompatible = actionBlueprint("auth-test", "only-bearer", {}, basicOnlyWrong.id);
    expect(() => runtime.service.create({ name: "Incompatible", blueprint: incompatible })).toThrow("incompatible auth type basic");

    const gmailConnection = runtime.connections.create({ name: "Gmail bearer", appId: "gmail", authType: "bearer", credentials: { token: "gmail-token" } });
    gmail.modules[1].connectionId = gmailConnection.id;
    const scenario = runtime.service.create({ name: "Will lose connection", blueprint: gmail });
    runtime.connections.delete(gmailConnection.id, gmailConnection.revision);
    expect(runtime.service.validateBlueprint(scenario.blueprint).valid).toBe(false);
    await expect(runtime.service.run(scenario.id, {}, 1)).rejects.toThrow("was not found");
    runtime.database.close();
  });

  it("uses one connection snapshot for the whole Run once even if the live connection is edited and deleted mid-run", async () => {
    const authSeen: string[] = [];
    const baseUrl = await listenHttp((request, response) => {
      authSeen.push(String(request.headers.authorization ?? ""));
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 22) });

    let markPaused!: () => void;
    let releasePause!: () => void;
    const paused = new Promise<void>((resolve) => { markPaused = resolve; });
    const release = new Promise<void>((resolve) => { releasePause = resolve; });
    runtime.registry.register(defineApp({
      manifest: {
        id: "snapshot-test",
        name: "Snapshot Test",
        version: "1",
        auth: { type: "none" },
        modules: [{ id: "pause", name: "Pause", kind: "action" }],
      },
      modules: {
        pause: defineModule({ id: "pause", name: "Pause", kind: "action" }, async ({ inputBundle }) => {
          markPaused();
          await release;
          return { bundles: [inputBundle] };
        }),
      },
    }));

    const connection = runtime.connections.create({
      name: "Snapshot bearer",
      appId: "http",
      authType: "bearer",
      credentials: { token: "SNAPSHOT_OLD_SECRET" },
    });
    const blueprint = basicBlueprint();
    blueprint.modules = [
      blueprint.modules[0],
      { id: "pause-2", number: 2, app: "snapshot-test", module: "pause", kind: "action", enabled: true, parameters: {} },
      {
        id: "http-3",
        number: 3,
        app: "http",
        module: "request",
        kind: "action",
        enabled: true,
        connectionId: connection.id,
        parameters: { method: "GET", url: `${baseUrl}/snapshot`, responseType: "json" },
      },
    ];
    blueprint.connections = [
      { id: "snapshot-edge-1", from: blueprint.modules[0].id, to: "pause-2" },
      { id: "snapshot-edge-2", from: "pause-2", to: "http-3" },
    ];
    const scenario = runtime.service.create({ name: "Connection snapshot", blueprint });

    const runPromise = runtime.service.run(scenario.id, {}, scenario.currentVersion);
    await paused;
    const edited = runtime.connections.update(connection.id, {
      expectedRevision: connection.revision,
      credentials: { token: "SNAPSHOT_NEW_SECRET" },
    });
    runtime.connections.delete(connection.id, edited.revision);
    expect(runtime.service.validateBlueprint(scenario.blueprint).valid).toBe(false);

    releasePause();
    const result = await runPromise;
    expect(result.status).toBe("success");
    expect(authSeen).toEqual(["Bearer SNAPSHOT_OLD_SECRET"]);
    runtime.database.close();
  });

  it("keeps the original connection revision and secret for an in-flight Run when the live connection is edited", async () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 23) });
    const observedTokens: unknown[] = [];
    let markPaused!: () => void;
    let releasePause!: () => void;
    const paused = new Promise<void>((resolve) => { markPaused = resolve; });
    const release = new Promise<void>((resolve) => { releasePause = resolve; });

    runtime.registry.register(defineApp({
      manifest: {
        id: "snapshot-edit-test",
        name: "Snapshot Edit Test",
        version: "1",
        auth: { type: "bearer" },
        modules: [
          { id: "pause", name: "Pause", kind: "action", connection: "none" },
          { id: "inspect", name: "Inspect connection", kind: "action", connection: "required", connectionAuth: ["bearer"] },
        ],
      },
      modules: {
        pause: defineModule({ id: "pause", name: "Pause", kind: "action", connection: "none" }, async ({ inputBundle }) => {
          markPaused();
          await release;
          return { bundles: [inputBundle] };
        }),
        inspect: defineModule({ id: "inspect", name: "Inspect connection", kind: "action", connection: "required", connectionAuth: ["bearer"] }, ({ connection }) => {
          observedTokens.push(connection?.credentials.token ?? null);
          return { bundles: [{ observed: true }] };
        }),
      },
    }));

    const connection = runtime.connections.create({
      name: "Snapshot edit bearer",
      appId: "snapshot-edit-test",
      authType: "bearer",
      credentials: { token: "SNAPSHOT_EDIT_OLD_SECRET" },
    });
    expect(connection.revision).toBe(1);
    const blueprint = basicBlueprint();
    blueprint.modules = [
      blueprint.modules[0],
      { id: "pause-2", number: 2, app: "snapshot-edit-test", module: "pause", kind: "action", enabled: true, parameters: {} },
      {
        id: "inspect-3",
        number: 3,
        app: "snapshot-edit-test",
        module: "inspect",
        kind: "action",
        enabled: true,
        connectionId: connection.id,
        parameters: {},
      },
    ];
    blueprint.connections = [
      { id: "snapshot-edit-edge-1", from: blueprint.modules[0].id, to: "pause-2" },
      { id: "snapshot-edit-edge-2", from: "pause-2", to: "inspect-3" },
    ];
    const scenario = runtime.service.create({ name: "Connection snapshot edit-only", blueprint });

    const runPromise = runtime.service.run(scenario.id, {}, scenario.currentVersion);
    await paused;
    const edited = runtime.connections.update(connection.id, {
      expectedRevision: connection.revision,
      credentials: { token: "SNAPSHOT_EDIT_NEW_SECRET" },
    });
    expect(edited.revision).toBe(2);
    expect(runtime.service.validateBlueprint(scenario.blueprint).valid).toBe(true);

    releasePause();
    const result = await runPromise;
    expect(result.status).toBe("success");
    expect(result.outputBundles).toEqual([{ observed: true }]);
    expect(observedTokens).toEqual(["SNAPSHOT_EDIT_OLD_SECRET"]);
    expect(runtime.connections.resolve(connection.id, "snapshot-edit-test", ["bearer"]).credentials.token).toBe("SNAPSHOT_EDIT_NEW_SECRET");
    runtime.database.close();
  });

  it("runs SQLite connector against a real local database", async () => {
    const dir = folder("makeian-dbconnector-");
    const targetPath = join(dir, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    target.close();
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 3) });
    const connection = runtime.connections.create({ name: "Local SQLite", appId: "database", authType: "none", settings: { driver: "sqlite", filename: targetPath }, credentials: {} });
    const insert = runtime.service.create({ name: "Insert", blueprint: actionBlueprint("database", "query", { sql: "INSERT INTO items(name) VALUES (?)", params: ["{{1.customer.name}}"], mode: "run" }, connection.id) });
    const inserted = await runtime.service.run(insert.id, triggerInput);
    expect(inserted.outputBundles[0]).toMatchObject({ changes: 1 });
    const physical = new DatabaseSync(targetPath, { readOnly: true });
    const physicalRows = physical.prepare("SELECT id, name FROM items ORDER BY id").all();
    physical.close();
    expect(physicalRows).toEqual([{ id: 1, name: "Ian" }]);
    const select = runtime.service.create({ name: "Select", blueprint: actionBlueprint("database", "query", { sql: "SELECT id, name FROM items ORDER BY id", params: [], mode: "all" }, connection.id) });
    const selected = await runtime.service.run(select.id, {});
    expect(selected.outputBundles[0]).toEqual({ rows: [{ id: 1, name: "Ian" }] });
    runtime.database.close();
  });

  it("sends real SMTP mail to a local test server with encrypted Basic credentials", async () => {
    const messages: string[] = [];
    const authSeen: Array<{ username: string; password: string }> = [];
    const smtp = new SMTPServer({
      secure: false,
      disabledCommands: ["STARTTLS"],
      authOptional: false,
      onAuth(auth, _session, callback) {
        authSeen.push({ username: String(auth.username ?? ""), password: String(auth.password ?? "") });
        if (auth.username === "tester" && auth.password === "SMTP_SECRET_456") callback(null, { user: auth.username });
        else callback(new Error("Invalid credentials"));
      },
      onData(stream, _session, callback) {
        const chunks: Buffer[] = [];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => { messages.push(Buffer.concat(chunks).toString("utf8")); callback(); });
      },
    });
    await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => smtp.close(() => resolve())));
    const address = smtp.server.address();
    if (!address || typeof address === "string") throw new Error("SMTP did not bind");

    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 4) });
    const connection = runtime.connections.create({
      name: "Local SMTP",
      appId: "smtp",
      authType: "basic",
      settings: { host: "127.0.0.1", port: address.port, secure: false, from: "from@example.test" },
      credentials: { username: "tester", password: "SMTP_SECRET_456" },
    });
    const scenario = runtime.service.create({
      name: "SMTP",
      blueprint: actionBlueprint("smtp", "send", { to: "to@example.test", subject: "Hola {{1.customer.name}}", text: "Mensaje local" }, connection.id),
    });
    const result = await runtime.service.run(scenario.id, triggerInput);
    expect(result.status).toBe("success");
    expect(authSeen).toEqual([{ username: "tester", password: "SMTP_SECRET_456" }]);
    expect(messages[0]).toContain("Subject: Hola Ian");
    const persisted = runtime.database.db.prepare("SELECT * FROM executions WHERE scenario_id = ?").get(scenario.id) as any;
    expect(JSON.stringify(persisted)).not.toContain("SMTP_SECRET_456");
    runtime.database.close();
  });
});
