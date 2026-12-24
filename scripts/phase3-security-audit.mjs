import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { SMTPServer } from "smtp-server";

const require = createRequire(import.meta.url);
const repoRoot = resolve(import.meta.dirname, "..");
const { createRuntime } = require(join(repoRoot, "dist", "runtime.js"));
const { buildServer } = require(join(repoRoot, "dist", "server", "app.js"));
const { defineApp, defineModule } = require(join(repoRoot, "dist", "apps", "sdk.js"));

const tempDir = mkdtempSync(join(tmpdir(), "makeian-phase3-final-security-"));
const dbPath = join(tempDir, "audit.sqlite");
const exportPath = join(tempDir, "exports.json");
const logPath = join(tempDir, "audit.log");
const missingKeyPath = join(tempDir, "missing-master.key");
const masterKey = randomBytes(32);
const runId = randomUUID().replaceAll("-", "");
const evidence = [];
const capturedErrors = [];
let httpServer;
let smtpServer;
let runtime;
let apiServer;

function note(step, detail) {
  evidence.push({ step, detail });
  console.log(`✓ ${step}: ${detail}`);
}

function actionBlueprint(app, module, parameters, connectionId) {
  return {
    schemaVersion: "1.0",
    modules: [
      { id: "m1", number: 1, app: "core", module: "manual", kind: "trigger", enabled: true, parameters: {} },
      { id: "m2", number: 2, app, module, kind: "action", enabled: true, parameters, ...(connectionId ? { connectionId } : {}) },
    ],
    connections: [{ id: "e1", from: "m1", to: "m2" }],
  };
}

function jsonEscape(value) {
  return JSON.stringify(value).slice(1, -1);
}

function assertNoSecrets(text, sentinels, label) {
  for (const sentinel of sentinels) {
    assert.equal(text.includes(sentinel), false, `${label} leaked sentinel ${sentinel}`);
  }
}

async function expectBadBind() {
  const badDb = join(tempDir, "bad-bind.sqlite");
  const child = spawn(process.execPath, [join(repoRoot, "dist", "index.js")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: "0.0.0.0",
      PORT: "0",
      MAKEIAN_DB_PATH: badDb,
      MAKEIAN_MASTER_KEY: masterKey.toString("base64"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const code = await new Promise((resolvePromise) => child.once("exit", resolvePromise));
  assert.notEqual(code, 0, "non-loopback HOST unexpectedly started");
  assert.match(output, /local-only.*non-loopback HOST/i);
}

try {
  const received = [];
  httpServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const echo = JSON.stringify({
      url: request.url,
      authorization: request.headers.authorization,
      apiKey: request.headers["x-final-api-key"],
      vendor: request.headers["x-shopify-access-token"],
      cookie: request.headers.cookie,
      body,
    });
    received.push(echo);
    response.statusCode = 500;
    response.end(echo);
  });
  await new Promise((resolvePromise) => httpServer.listen(0, "127.0.0.1", resolvePromise));
  const httpAddress = httpServer.address();
  assert.ok(httpAddress && typeof httpAddress !== "string");
  const httpBase = `http://127.0.0.1:${httpAddress.port}`;

  const smtpPassword = `P3_FINAL_SMTP_${runId}`;
  smtpServer = new SMTPServer({
    secure: false,
    disabledCommands: ["STARTTLS"],
    authOptional: false,
    onAuth(auth, _session, callback) {
      callback(new Error(`Rejected SMTP password ${String(auth.password ?? "")}`));
    },
  });
  await new Promise((resolvePromise) => smtpServer.listen(0, "127.0.0.1", resolvePromise));
  const smtpAddress = smtpServer.server.address();
  assert.ok(smtpAddress && typeof smtpAddress !== "string");

  runtime = createRuntime({ databasePath: dbPath, masterKey });
  apiServer = buildServer(runtime.service, runtime.connections);

  const values = {
    apiHeader: `P3_FINAL_API_HEADER_${runId}`,
    bearer: `P3_FINAL_BEARER_${runId}`,
    basicUser: `P3_FINAL_BASIC_USER_${runId}`,
    basicPassword: `P3_FINAL_BASIC_PASSWORD_${runId}`,
    query: `P3 FINAL QUERY \"/${runId} +=`,
    vendor: `P3_FINAL_VENDOR_${runId}`,
    cookie: `P3_FINAL_COOKIE_${runId}`,
    oauthClientSecret: `P3_FINAL_OAUTH_CLIENT_${runId}`,
    oauthAccess: `P3_FINAL_OAUTH_ACCESS_${runId}`,
    oauthRefresh: `P3_FINAL_OAUTH_REFRESH_${runId}`,
    secretSetting: `P3_FINAL_CONNECTION_FIELD_${runId}`,
    recursiveBody: `P3_FINAL_BODY_${runId}`,
    smtpPassword,
  };

  runtime.registry.register(defineApp({
    manifest: {
      id: "final-secret-setting-audit",
      name: "Final secret setting audit",
      version: "1.0.0",
      auth: { type: "none" },
      connectionFields: [
        { name: "publicSetting", label: "Public", type: "string", required: true },
        { name: "privateSetting", label: "Private", type: "string", required: true, secret: true },
      ],
      modules: [{ id: "show", name: "Show", kind: "action", connection: "required", connectionAuth: ["none"] }],
    },
    modules: {
      show: defineModule({ id: "show", name: "Show", kind: "action", connection: "required", connectionAuth: ["none"] }, ({ connection }) => ({
        bundles: [{ privateSetting: connection?.settings.privateSetting ?? null }],
      })),
    },
  }));

  const connections = {
    apiHeader: runtime.connections.create({ name: "API header", appId: "http", authType: "apiKey", credentials: { name: "X-Final-Api-Key", value: values.apiHeader, location: "header" } }),
    bearer: runtime.connections.create({ name: "Bearer", appId: "http", authType: "bearer", credentials: { token: values.bearer } }),
    basic: runtime.connections.create({ name: "Basic", appId: "http", authType: "basic", credentials: { username: values.basicUser, password: values.basicPassword } }),
    query: runtime.connections.create({ name: "Query", appId: "http", authType: "apiKey", credentials: { name: "api_secret", value: values.query, location: "query" } }),
    custom: runtime.connections.create({ name: "Vendor custom", appId: "http", authType: "customHeaders", credentials: { headers: { "X-Shopify-Access-Token": values.vendor, Cookie: `sid=${values.cookie}` } } }),
    oauth: runtime.connections.create({ name: "OAuth", appId: "http", authType: "oauth2", credentials: { clientId: "local-client", clientSecret: values.oauthClientSecret, accessToken: values.oauthAccess, refreshToken: values.oauthRefresh, tokenType: "Bearer" } }),
    secretSetting: runtime.connections.create({ name: "Secret field", appId: "final-secret-setting-audit", authType: "none", settings: { publicSetting: "visible", privateSetting: values.secretSetting }, credentials: {} }),
    smtp: runtime.connections.create({ name: "SMTP", appId: "smtp", authType: "basic", settings: { host: "127.0.0.1", port: smtpAddress.port, secure: false, from: "from@local.test" }, credentials: { username: `smtp-${runId}`, password: values.smtpPassword } }),
  };

  const secretSettingRow = runtime.database.db.prepare("SELECT settings_json FROM connections WHERE id = ?").get(connections.secretSetting.id);
  assert.equal(String(secretSettingRow.settings_json).includes(values.secretSetting), false);
  assert.deepEqual(connections.secretSetting.settings, { publicSetting: "visible" });
  note("secret connectionFields", "secret connection settings stay out of settings_json and public summaries");

  const httpCases = [
    ["api-header", connections.apiHeader],
    ["bearer", connections.bearer],
    ["basic", connections.basic],
    ["query", connections.query],
    ["custom", connections.custom],
    ["oauth", connections.oauth],
  ];
  const scenarioIds = [];
  for (const [name, connection] of httpCases) {
    const scenario = runtime.service.create({ name: `audit-${name}`, blueprint: actionBlueprint("http", "request", { method: "GET", url: `${httpBase}/fail`, responseType: "text" }, connection.id) });
    scenarioIds.push(scenario.id);
    try {
      await runtime.service.run(scenario.id, {});
      assert.fail(`${name} audit request unexpectedly succeeded`);
    } catch (error) {
      capturedErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  assert.equal(received.length, httpCases.length);

  const secretOutputScenario = runtime.service.create({ name: "secret-setting-output", blueprint: actionBlueprint("final-secret-setting-audit", "show", {}, connections.secretSetting.id) });
  scenarioIds.push(secretOutputScenario.id);
  const secretOutput = await runtime.service.run(secretOutputScenario.id, {});
  assert.equal(JSON.stringify(secretOutput).includes(values.secretSetting), false);
  assert.ok(JSON.stringify(secretOutput).includes("[REDACTED]"));

  const smtpScenario = runtime.service.create({ name: "smtp-reject", blueprint: actionBlueprint("smtp", "send", { to: "to@local.test", subject: "Security audit", text: "test" }, connections.smtp.id) });
  scenarioIds.push(smtpScenario.id);
  try {
    await runtime.service.run(smtpScenario.id, {});
    assert.fail("SMTP audit unexpectedly succeeded");
  } catch (error) {
    capturedErrors.push(error instanceof Error ? error.message : String(error));
  }

  for (const parameters of [
    { method: "GET", url: "http://127.0.0.1/", headers: { XShopifyAccessToken: values.recursiveBody } },
    { method: "POST", url: "http://127.0.0.1/", body: { nested: { client_secret: values.recursiveBody } }, bodyMode: "json" },
    { method: "POST", url: "http://127.0.0.1/", body: [{ password: values.recursiveBody }], bodyMode: "json" },
    { method: "POST", url: "http://127.0.0.1/", body: `client_secret=${values.recursiveBody}`, bodyMode: "text" },
    { method: "POST", url: "http://127.0.0.1/", body: JSON.stringify({ password: values.recursiveBody }), bodyMode: "text" },
    { method: "GET", url: `http://127.0.0.1/?api_key=${encodeURIComponent(values.recursiveBody)}` },
  ]) {
    assert.throws(() => runtime.service.create({ name: "blueprint-secret-rejected", blueprint: actionBlueprint("http", "request", parameters) }), /vault connection/);
  }
  note("blueprint secret boundary", "vendor headers, URL query credentials and recursive body secrets are rejected before scenario persistence/export");

  const listResponse = await apiServer.inject({ method: "GET", url: "/api/connections", headers: { host: "127.0.0.1:3210" } });
  assert.equal(listResponse.statusCode, 200);
  const listText = listResponse.body;
  assert.equal(listText.includes("encrypted_payload"), false);
  assert.equal(listText.includes("ciphertext"), false);
  assert.equal(listText.includes("credentials"), false);

  const badHost = await apiServer.inject({ method: "GET", url: "/api/apps", headers: { host: "attacker.example:3210" } });
  const badOrigin = await apiServer.inject({ method: "GET", url: "/api/apps", headers: { host: "127.0.0.1:3210", origin: "http://attacker.example:3210" } });
  const goodOrigin = await apiServer.inject({ method: "GET", url: "/api/apps", headers: { host: "127.0.0.1:3210", origin: "http://localhost:5173" } });
  assert.equal(badHost.statusCode, 403);
  assert.equal(badOrigin.statusCode, 403);
  assert.equal(goodOrigin.statusCode, 200);
  for (const host of ["localhost:notaport", "[::1]:notaport", "localhost:70000", "localhost.evil:3210"]) {
    const malformedHost = await apiServer.inject({ method: "GET", url: "/api/apps", headers: { host } });
    assert.equal(malformedHost.statusCode, 403, `malformed Host ${host} was accepted`);
  }
  for (const origin of ["ftp://localhost:21", "http://user:pass@localhost:5173", "http://localhost:5173/path", "null", "not a url"]) {
    const malformedOrigin = await apiServer.inject({ method: "GET", url: "/api/apps", headers: { host: "localhost:3210", origin } });
    assert.equal(malformedOrigin.statusCode, 403, `malformed Origin ${origin} was accepted`);
  }
  await expectBadBind();
  note("local-only hardening", "non-loopback and malformed Host/Origin are 403, non-loopback bind refuses startup, and canonical loopback requests remain usable");

  const exports = scenarioIds.map((id) => runtime.service.exportBlueprint(id));
  writeFileSync(exportPath, JSON.stringify(exports, null, 2));
  writeFileSync(logPath, capturedErrors.join("\n"));

  const basicRaw = `${values.basicUser}:${values.basicPassword}`;
  const basic64 = Buffer.from(basicRaw, "utf8").toString("base64");
  const smtpPlain64 = Buffer.from(`\0smtp-${runId}\0${values.smtpPassword}`, "utf8").toString("base64");
  const derived = [
    ...Object.values(values),
    basicRaw,
    basic64,
    `Basic ${basic64}`,
    `Bearer ${values.bearer}`,
    `Bearer ${values.oauthAccess}`,
    encodeURIComponent(values.query),
    new URLSearchParams({ value: values.query }).toString().slice("value=".length),
    jsonEscape(values.query),
    `sid=${values.cookie}`,
    Buffer.from(values.smtpPassword, "utf8").toString("base64"),
    smtpPlain64,
  ];

  assertNoSecrets(listText, derived, "GET /api/connections");
  const walScanProbe = `P3_WAL_SCAN_PROBE_${runId}`;
  runtime.database.db.exec("PRAGMA wal_autocheckpoint=0;");
  runtime.database.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  runtime.database.db.exec("CREATE TABLE IF NOT EXISTS __security_wal_probe(value TEXT NOT NULL);");
  runtime.database.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  runtime.database.db.prepare("INSERT INTO __security_wal_probe(value) VALUES (?)").run(walScanProbe);
  const tableDump = JSON.stringify({
    connections: runtime.database.db.prepare("SELECT id, app_id, auth_type, settings_json, encrypted_payload FROM connections").all(),
    versions: runtime.database.db.prepare("SELECT blueprint_json FROM scenario_versions").all(),
    executions: runtime.database.db.prepare("SELECT input_json, output_json, error_json, steps_json FROM executions").all(),
  });
  assertNoSecrets(tableDump, derived, "SQLite table dump");
  const exportText = readFileSync(exportPath, "utf8");
  assertNoSecrets(exportText, derived, "exports");
  assert.doesNotMatch(
    exportText,
    /"(?:credentials|encrypted_payload|ciphertext|secretSettings|clientSecret|accessToken|refreshToken)"\s*:/,
    "exports exposed vault-shaped credential material",
  );
  assertNoSecrets(readFileSync(logPath, "utf8"), derived, "captured logs");

  const physicalPaths = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const scannedPhysicalArtifacts = new Map();
  for (const path of physicalPaths) {
    assert.ok(existsSync(path), `expected physical SQLite artifact ${path} to exist before secret scan`);
    const bytes = readFileSync(path);
    scannedPhysicalArtifacts.set(path, bytes);
    for (const sentinel of derived) {
      assert.equal(bytes.includes(Buffer.from(sentinel, "utf8")), false, `${path} leaked sentinel ${sentinel}`);
    }
  }
  assert.deepEqual([...scannedPhysicalArtifacts.keys()], physicalPaths, "physical secret scan did not open every required SQLite artifact");
  const mainBytes = scannedPhysicalArtifacts.get(dbPath);
  const walBytes = scannedPhysicalArtifacts.get(`${dbPath}-wal`);
  const shmBytes = scannedPhysicalArtifacts.get(`${dbPath}-shm`);
  assert.ok(mainBytes && walBytes && shmBytes, "physical SQLite scan did not retain bytes for DB/WAL/SHM");
  assert.equal(mainBytes.includes(Buffer.from(walScanProbe, "utf8")), false, "WAL-only scan probe unexpectedly reached the main DB");
  assert.equal(walBytes.includes(Buffer.from(walScanProbe, "utf8")), true, "WAL content was not actually opened/scanned");
  assert.ok(shmBytes.length > 0, "SHM content was not actually opened/scanned");
  note("literal secret scan", "unique raw + derived sentinels are absent from tables, executions/steps/errors, exports, logs, SQLite/WAL/SHM");

  const bearerRow = runtime.database.db.prepare("SELECT encrypted_payload FROM connections WHERE id = ?").get(connections.bearer.id);
  const originalPayload = bearerRow.encrypted_payload;
  const tampered = JSON.parse(originalPayload);
  tampered.tag = `${tampered.tag[0] === "A" ? "B" : "A"}${tampered.tag.slice(1)}`;
  runtime.database.db.prepare("UPDATE connections SET encrypted_payload = ? WHERE id = ?").run(JSON.stringify(tampered), connections.bearer.id);
  assert.throws(() => runtime.connectionRepository.resolve(connections.bearer.id), /could not be decrypted/);
  runtime.database.db.prepare("UPDATE connections SET encrypted_payload = ? WHERE id = ?").run(originalPayload, connections.bearer.id);

  const countBeforeKeyChecks = runtime.database.db.prepare("SELECT COUNT(*) AS count FROM connections").get().count;
  await apiServer.close();
  apiServer = null;
  runtime.database.close();
  runtime = null;

  assert.throws(() => createRuntime({ databasePath: dbPath, masterKey: randomBytes(32) }), /could not be decrypted/);
  const previousEnvKey = process.env.MAKEIAN_MASTER_KEY;
  delete process.env.MAKEIAN_MASTER_KEY;
  try {
    let unexpectedRuntime = null;
    let missingKeyError = null;
    try {
      unexpectedRuntime = createRuntime({ databasePath: dbPath, masterKeyPath: missingKeyPath });
    } catch (error) {
      missingKeyError = error;
    }
    if (unexpectedRuntime) unexpectedRuntime.database.close();
    assert.ok(missingKeyError, "missing master key unexpectedly opened a non-empty encrypted vault");
    assert.match(String(missingKeyError.message ?? missingKeyError), /missing but encrypted connections already exist/);
  } finally {
    if (previousEnvKey === undefined) delete process.env.MAKEIAN_MASTER_KEY;
    else process.env.MAKEIAN_MASTER_KEY = previousEnvKey;
  }
  const reopened = createRuntime({ databasePath: dbPath, masterKey });
  assert.equal(reopened.database.db.prepare("SELECT COUNT(*) AS count FROM connections").get().count, countBeforeKeyChecks);
  reopened.database.close();
  note("vault fail-closed", "tampered ciphertext, wrong key and lost key fail closed; wrong key cannot create a mixed-key vault");

  for (const path of readdirSync(tempDir).map((name) => join(tempDir, name))) {
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    for (const sentinel of derived) {
      assert.equal(bytes.includes(Buffer.from(sentinel, "utf8")), false, `temp artifact ${path} leaked sentinel ${sentinel}`);
    }
  }
  note("temp artifact scan", "all final security-audit temp artifacts are free of credential sentinels");

  console.log("PHASE3_SECURITY_AUDIT_OK", JSON.stringify({ checks: evidence.length, runId, evidence }));
} finally {
  if (apiServer) await apiServer.close().catch(() => {});
  if (runtime) runtime.database.close();
  if (httpServer) await new Promise((resolvePromise) => httpServer.close(() => resolvePromise()));
  if (smtpServer) await new Promise((resolvePromise) => smtpServer.close(() => resolvePromise()));
  rmSync(tempDir, { recursive: true, force: true });
}
