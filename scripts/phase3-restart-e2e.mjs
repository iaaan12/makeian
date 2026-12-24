import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";

const repoRoot = resolve(import.meta.dirname, "..");
const distIndex = join(repoRoot, "dist", "index.js");
assert.ok(existsSync(distIndex), "dist/index.js is missing; run npm run build before this script");
const requireFromRepo = createRequire(join(repoRoot, "package.json"));
assert.equal(resolve(requireFromRepo.resolve("makeian/sdk")), join(repoRoot, "src", "apps", "sdk.ts"), "makeian/sdk did not resolve to this project tree");
assert.ok(resolve(requireFromRepo.resolve("tsx/cjs/api")).startsWith(join(repoRoot, "node_modules")), "tsx runtime did not resolve from this project node_modules");

const tempDir = mkdtempSync(join(tmpdir(), "makeian-phase3-restart-"));
const dbPath = join(tempDir, "makeian.sqlite");
const missingKeyPath = join(tempDir, "missing-master.key");
const masterKey = randomBytes(32).toString("base64");
const restartSecret = `P3_RESTART_BEARER_${randomUUID()}`;
const pluginId = `phase3-dropin-${randomUUID().slice(0, 8)}`;
const pluginDir = join(repoRoot, "apps", `__e2e_dropin_${pluginId}`);
const pluginPath = join(pluginDir, "app.ts");
const evidence = [];
const requests = [];
const childLogs = [];
let child = null;
let browser = null;

function note(step, detail) {
  evidence.push({ step, detail });
  console.log(`✓ ${step}: ${detail}`);
}

function minimalBlueprint(action) {
  return {
    schemaVersion: "1.0",
    modules: [
      { id: "m1", number: 1, app: "core", module: "manual", kind: "trigger", enabled: true, parameters: {} },
      { id: "m2", number: 2, enabled: true, ...action },
    ],
    connections: [{ id: "e1", from: "m1", to: "m2" }],
  };
}

async function api(baseUrl, path, init = {}, expected = 200) {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(new URL(path, `${baseUrl}/`), { ...init, headers });
  const text = await response.text();
  assert.equal(response.status, expected, `${init.method ?? "GET"} ${path}: expected ${expected}, got ${response.status}: ${text}`);
  if (!text) return null;
  return JSON.parse(text);
}

async function waitForHealth(baseUrl) {
  const deadline = Date.now() + 10_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw lastError ?? new Error(`Timed out waiting for ${baseUrl}/health`);
}

async function startMakeian(extraEnv = {}) {
  const logs = { stdout: "", stderr: "" };
  const processHandle = spawn(process.execPath, [distIndex], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: "0",
      HOST: "127.0.0.1",
      MAKEIAN_DB_PATH: dbPath,
      MAKEIAN_MASTER_KEY: masterKey,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child = processHandle;
  childLogs.push(logs);
  processHandle.stdout.setEncoding("utf8");
  processHandle.stderr.setEncoding("utf8");
  processHandle.stdout.on("data", (chunk) => { logs.stdout += chunk; });
  processHandle.stderr.on("data", (chunk) => { logs.stderr += chunk; });

  const baseUrl = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out starting Makeian\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`)), 10_000);
    const inspect = () => {
      const match = logs.stdout.match(/Makeian listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if (!match) return;
      clearTimeout(timer);
      cleanup();
      resolvePromise(match[1]);
    };
    const exited = (code) => {
      clearTimeout(timer);
      cleanup();
      reject(new Error(`Makeian exited before listening (${code})\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`));
    };
    const cleanup = () => {
      processHandle.stdout.off("data", inspect);
      processHandle.off("exit", exited);
    };
    processHandle.stdout.on("data", inspect);
    processHandle.on("exit", exited);
    inspect();
  });
  await waitForHealth(baseUrl);
  return { processHandle, baseUrl, logs };
}

async function stopMakeian(processHandle) {
  if (!processHandle || processHandle.exitCode !== null) return;
  const exited = new Promise((resolvePromise) => processHandle.once("exit", resolvePromise));
  processHandle.kill("SIGTERM");
  const completed = await Promise.race([
    exited.then(() => true),
    new Promise((resolvePromise) => setTimeout(() => resolvePromise(false), 5_000)),
  ]);
  if (!completed && processHandle.exitCode === null) {
    processHandle.kill("SIGKILL");
    await exited;
  }
  if (child === processHandle) child = null;
}

async function expectMissingKeyStartupFailure() {
  const logs = { stdout: "", stderr: "" };
  const env = { ...process.env };
  delete env.MAKEIAN_MASTER_KEY;
  Object.assign(env, {
    PORT: "0",
    HOST: "127.0.0.1",
    MAKEIAN_DB_PATH: dbPath,
    MAKEIAN_MASTER_KEY_FILE: missingKeyPath,
  });
  const processHandle = spawn(process.execPath, [distIndex], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  processHandle.stdout.setEncoding("utf8");
  processHandle.stderr.setEncoding("utf8");
  processHandle.stdout.on("data", (chunk) => { logs.stdout += chunk; });
  processHandle.stderr.on("data", (chunk) => { logs.stderr += chunk; });
  const outcome = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for missing-key startup result\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`));
    }, 10_000);
    const inspect = () => {
      if (!/Makeian listening at http:\/\/127\.0\.0\.1:\d+/.test(logs.stdout)) return;
      clearTimeout(timer);
      cleanup();
      resolvePromise({ started: true, exitCode: null });
    };
    const exited = (exitCode) => {
      clearTimeout(timer);
      cleanup();
      resolvePromise({ started: false, exitCode });
    };
    const cleanup = () => {
      processHandle.stdout.off("data", inspect);
      processHandle.off("exit", exited);
    };
    processHandle.stdout.on("data", inspect);
    processHandle.on("exit", exited);
    inspect();
  }).catch(async (error) => {
    await stopMakeian(processHandle);
    throw error;
  });
  if (outcome.started) {
    await stopMakeian(processHandle);
    assert.fail("Makeian unexpectedly started without a master key over a non-empty vault");
  }
  const exitCode = outcome.exitCode;
  assert.notEqual(exitCode, 0, "Makeian unexpectedly started without a master key over a non-empty vault");
  assert.match(`${logs.stdout}\n${logs.stderr}`, /missing but encrypted connections already exist/);
}

const mockServer = createServer((request, response) => {
  requests.push({ url: request.url, authorization: request.headers.authorization });
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ ok: true, requestNumber: requests.length }));
});

try {
  await new Promise((resolvePromise) => mockServer.listen(0, "127.0.0.1", resolvePromise));
  const mockAddress = mockServer.address();
  if (!mockAddress || typeof mockAddress === "string") throw new Error("Restart HTTP mock did not bind");
  const mockUrl = `http://127.0.0.1:${mockAddress.port}`;

  const buildMtime = statSync(distIndex).mtimeMs;
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(pluginPath, `
import { defineApp, defineModule } from "makeian/sdk";

const marker: string = "post-build-ts-runtime";
const moduleManifest = {
  id: "echo",
  name: "Post-build TS echo",
  kind: "action" as const,
  input: [{ name: "value", label: "Value", type: "string" as const }],
  output: [{ name: "marker", label: "Marker", type: "string" as const }, { name: "value", label: "Value", type: "any" as const }],
};

export default defineApp({
  manifest: {
    id: ${JSON.stringify(pluginId)},
    name: "Phase 3 drop-in TS",
    version: "1.0.0",
    auth: { type: "none" },
    modules: [moduleManifest],
  },
  modules: {
    echo: defineModule({ id: "echo", name: "Post-build TS echo", kind: "action" }, ({ parameters }) => ({ bundles: [{ marker, value: parameters.value ?? null }] })),
  },
});
`);
  assert.ok(statSync(pluginPath).mtimeMs >= buildMtime, "Drop-in plugin was not created after the current build");
  assert.equal(existsSync(join(repoRoot, "dist", "apps", `__e2e_dropin_${pluginId}`)), false, "Drop-in plugin unexpectedly exists in dist");

  const first = await startMakeian();
  const apps = await api(first.baseUrl, "/api/apps");
  assert.ok(apps.some((app) => app.id === pluginId), "Post-build TS app is missing from /api/apps");

  const connection = await api(first.baseUrl, "/api/connections", {
    method: "POST",
    body: JSON.stringify({ name: "Restart bearer", appId: "http", authType: "bearer", credentials: { token: restartSecret } }),
  }, 201);
  const httpScenario = await api(first.baseUrl, "/api/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "Physical restart HTTP",
      blueprint: minimalBlueprint({
        app: "http",
        module: "request",
        kind: "action",
        connectionId: connection.id,
        parameters: { method: "GET", url: `${mockUrl}/restart`, responseType: "json" },
      }),
    }),
  }, 201);
  const pluginScenario = await api(first.baseUrl, "/api/scenarios", {
    method: "POST",
    body: JSON.stringify({
      name: "Post-build plugin execution",
      blueprint: minimalBlueprint({ app: pluginId, module: "echo", kind: "action", parameters: { value: "before-restart" } }),
    }),
  }, 201);

  const revisedConnection = await api(first.baseUrl, `/api/connections/${connection.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: connection.revision, name: "Restart bearer r2" }),
  });
  const revisedBlueprint = structuredClone(httpScenario.blueprint);
  revisedBlueprint.modules[1].parameters.query = { persisted: "v2" };
  const versionedScenario = await api(first.baseUrl, `/api/scenarios/${httpScenario.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: httpScenario.revision, blueprint: revisedBlueprint }),
  });
  const revisedScenario = await api(first.baseUrl, `/api/scenarios/${httpScenario.id}`, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: versionedScenario.revision, name: "Physical restart HTTP r3-v2" }),
  });
  assert.equal(revisedConnection.revision, 2);
  assert.equal(revisedScenario.revision, 3);
  assert.equal(revisedScenario.currentVersion, 2);

  const firstHttpRun = await api(first.baseUrl, `/api/scenarios/${revisedScenario.id}/run`, {
    method: "POST",
    body: JSON.stringify({ input: {}, expectedVersion: revisedScenario.currentVersion }),
  });
  assert.equal(firstHttpRun.status, "success");
  assert.equal(requests.at(-1)?.authorization, `Bearer ${restartSecret}`);
  const firstPluginRun = await api(first.baseUrl, `/api/scenarios/${pluginScenario.id}/run`, {
    method: "POST",
    body: JSON.stringify({ input: {}, expectedVersion: pluginScenario.currentVersion }),
  });
  assert.deepEqual(firstPluginRun.outputBundles, [{ marker: "post-build-ts-runtime", value: "before-restart" }]);

  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(`${first.baseUrl}/?scenario=${pluginScenario.id}`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Post-build TS echo/ }).waitFor({ timeout: 10_000 });
  await browser.close();
  browser = null;
  note("TS drop-in post-build", "app.ts created after build appeared in /api/apps, static UI palette, and executed through the engine without recompilation");

  const firstSnapshot = {
    connectionId: revisedConnection.id,
    connectionRevision: revisedConnection.revision,
    scenarioId: revisedScenario.id,
    scenarioRevision: revisedScenario.revision,
    scenarioVersion: revisedScenario.currentVersion,
    blueprint: revisedScenario.blueprint,
  };
  assert.ok(firstSnapshot.connectionRevision > 1, "Restart snapshot must use a non-baseline connection revision");
  assert.ok(firstSnapshot.scenarioRevision > 1, "Restart snapshot must use a non-baseline scenario revision");
  assert.ok(firstSnapshot.scenarioVersion > 1, "Restart snapshot must use a non-baseline scenario version");
  await stopMakeian(first.processHandle);

  const second = await startMakeian();
  const connections = await api(second.baseUrl, "/api/connections");
  const restoredConnection = connections.find((candidate) => candidate.id === firstSnapshot.connectionId);
  assert.ok(restoredConnection, "Connection disappeared after physical restart");
  assert.equal(restoredConnection.revision, firstSnapshot.connectionRevision);
  assert.equal(JSON.stringify(restoredConnection).includes(restartSecret), false);
  const restoredScenario = await api(second.baseUrl, `/api/scenarios/${firstSnapshot.scenarioId}`);
  assert.equal(restoredScenario.revision, firstSnapshot.scenarioRevision);
  assert.equal(restoredScenario.currentVersion, firstSnapshot.scenarioVersion);
  assert.deepEqual(restoredScenario.blueprint, firstSnapshot.blueprint);
  assert.equal(restoredScenario.blueprint.modules[1].connectionId, firstSnapshot.connectionId);

  const secondHttpRun = await api(second.baseUrl, `/api/scenarios/${restoredScenario.id}/run`, {
    method: "POST",
    body: JSON.stringify({ input: {}, expectedVersion: restoredScenario.currentVersion }),
  });
  assert.equal(secondHttpRun.status, "success");
  assert.equal(requests.at(-1)?.authorization, `Bearer ${restartSecret}`);
  const secondPluginRun = await api(second.baseUrl, `/api/scenarios/${pluginScenario.id}/run`, {
    method: "POST",
    body: JSON.stringify({ input: {}, expectedVersion: pluginScenario.currentVersion }),
  });
  assert.deepEqual(secondPluginRun.outputBundles, [{ marker: "post-build-ts-runtime", value: "before-restart" }]);
  const appsAfterRestart = await api(second.baseUrl, "/api/apps");
  assert.ok(appsAfterRestart.some((app) => app.id === pluginId));
  note("physical restart", "same SQLite + same master key restored connection/scenario revisions, connectionId, plugin discovery, and Run once without re-entering secrets");
  await stopMakeian(second.processHandle);

  await assert.rejects(
    () => startMakeian({ MAKEIAN_MASTER_KEY: randomBytes(32).toString("base64") }),
    /could not be decrypted/,
  );
  await expectMissingKeyStartupFailure();
  note("master key fail-closed", "wrong key and missing key both refuse startup over a non-empty encrypted vault, preventing split-key writes");

  const persisted = new DatabaseSync(dbPath, { readOnly: true });
  const tables = JSON.stringify({
    connections: persisted.prepare("SELECT settings_json, encrypted_payload FROM connections").all(),
    versions: persisted.prepare("SELECT blueprint_json FROM scenario_versions").all(),
    executions: persisted.prepare("SELECT input_json, output_json, error_json, steps_json FROM executions").all(),
  });
  persisted.close();
  assert.equal(tables.includes(restartSecret), false, "Restart sentinel leaked into persisted table content");
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(path)) continue;
    assert.equal(readFileSync(path).includes(Buffer.from(restartSecret, "utf8")), false, `Restart sentinel leaked into ${path}`);
  }
  for (const logs of childLogs) {
    assert.equal(`${logs.stdout}\n${logs.stderr}`.includes(restartSecret), false, "Restart sentinel leaked into Makeian process logs");
  }
  note("restart secret audit", "same-key restart plus wrong-key/missing-key startup failures left no plaintext restart sentinel in DB/WAL/SHM/history/process logs");

  console.log("PHASE3_RESTART_E2E_OK", JSON.stringify({ checks: evidence.length, pluginId, scenarioId: revisedScenario.id, evidence }));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (child) await stopMakeian(child).catch(() => {});
  await new Promise((resolvePromise) => mockServer.close(() => resolvePromise()));
  rmSync(pluginDir, { recursive: true, force: true });
  rmSync(tempDir, { recursive: true, force: true });
}
