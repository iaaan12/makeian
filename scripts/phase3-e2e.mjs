import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { SMTPServer } from "smtp-server";

const baseUrl = process.env.MAKEIAN_E2E_URL ?? "http://127.0.0.1:5173";
const databasePath = process.env.MAKEIAN_E2E_DB_PATH;
if (!databasePath) {
  throw new Error("MAKEIAN_E2E_DB_PATH is required and must point to the same isolated SQLite file used by the Makeian server under test");
}
const tempDir = mkdtempSync(join(tmpdir(), "makeian-phase3-e2e-"));
const evidence = [];
const httpRequests = [];
const smtpMessages = [];
const smtpAuth = [];
const API_SECRET_1 = "P3_API_SENTINEL_A1";
const API_SECRET_2 = "P3_API_SENTINEL_B2";
const BEARER_SECRET = "P3_BEARER_SENTINEL_C3";
const SMTP_SECRET = "P3_SMTP_SENTINEL_D4";

function note(step, detail) {
  evidence.push({ step, detail });
  console.log(`✓ ${step}: ${detail}`);
}

function absoluteUrl(path) {
  return new URL(path, `${baseUrl.replace(/\/$/, "")}/`).href;
}

const httpServer = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const rawBody = Buffer.concat(chunks).toString("utf8");
  const url = new URL(request.url ?? "/", "http://local.test");
  httpRequests.push({
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams.entries()),
    apiKey: request.headers["x-e2e-key"],
    authorization: request.headers.authorization,
    body: rawBody,
  });
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({
    received: rawBody ? JSON.parse(rawBody) : null,
    query: Object.fromEntries(url.searchParams.entries()),
    path: url.pathname,
  }));
});
await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const httpAddress = httpServer.address();
if (!httpAddress || typeof httpAddress === "string") throw new Error("HTTP mock failed to bind");
const mockHttpUrl = `http://127.0.0.1:${httpAddress.port}`;

const smtpServer = new SMTPServer({
  secure: false,
  disabledCommands: ["STARTTLS"],
  authOptional: false,
  onAuth(auth, _session, callback) {
    smtpAuth.push({ username: String(auth.username ?? ""), password: String(auth.password ?? "") });
    if (auth.username === "phase3" && auth.password === SMTP_SECRET) callback(null, { user: "phase3" });
    else callback(new Error("Invalid credentials"));
  },
  onData(stream, _session, callback) {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => { smtpMessages.push(Buffer.concat(chunks).toString("utf8")); callback(); });
  },
});
await new Promise((resolve) => smtpServer.listen(0, "127.0.0.1", resolve));
const smtpAddress = smtpServer.server.address();
if (!smtpAddress || typeof smtpAddress === "string") throw new Error("SMTP mock failed to bind");

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1500, height: 1100 } });

async function waitValid() {
  await page.getByText("Blueprint válido · listo para guardar/ejecutar").waitFor({ timeout: 10_000 });
}

async function connectNodes(sourceText, targetText) {
  const source = page.locator(".react-flow__node").filter({ hasText: sourceText }).first();
  const target = page.locator(".react-flow__node").filter({ hasText: targetText }).first();
  await source.locator(".react-flow__handle.source").dragTo(target.locator(".react-flow__handle.target"), { force: true });
}

async function selectNode(text) {
  const locator = page.locator(".react-flow__node").filter({ hasText: text }).first();
  await locator.click();
  await page.waitForFunction((nodeText) => {
    return [...document.querySelectorAll(".react-flow__node.selected")]
      .some((node) => node.textContent?.includes(nodeText));
  }, text);
  return locator;
}

async function createConnectionApi(payload) {
  const response = await page.request.post(absoluteUrl("/api/connections"), { data: payload });
  assert.equal(response.status(), 201, await response.text());
  return response.json();
}

async function createScenarioApi(name, blueprint) {
  const response = await page.request.post(absoluteUrl("/api/scenarios"), { data: { name, blueprint } });
  assert.equal(response.status(), 201, await response.text());
  return response.json();
}

async function runScenarioApi(scenario, input) {
  const response = await page.request.post(absoluteUrl(`/api/scenarios/${scenario.id}/run`), {
    data: { input, expectedVersion: scenario.currentVersion },
  });
  assert.equal(response.status(), 200, await response.text());
  return response.json();
}

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Makeian" }).waitFor();

  const appsResponse = await page.request.get(absoluteUrl("/api/apps"));
  assert.equal(appsResponse.status(), 200);
  const apps = await appsResponse.json();
  const appIds = apps.map((app) => app.id);
  for (const expected of ["http", "webhooks", "gmail", "google-sheets", "shopify", "whatsapp-business", "boti", "gemini", "database", "smtp"]) {
    assert.ok(appIds.includes(expected), `Missing factory app ${expected}`);
  }
  note("factory apps", "10 connector families are served dynamically by /api/apps");

  const appSelect = page.getByLabel("App de conexión");
  const authSelect = page.getByLabel("Tipo de autenticación");
  const authOptionValues = async () => authSelect.locator("option").evaluateAll((options) => options.map((option) => option.value));
  await appSelect.selectOption("database");
  assert.deepEqual(await authOptionValues(), ["none", "basic"]);
  await page.getByLabel("Driver").waitFor();
  await page.getByLabel("SQLite file").waitFor();
  await appSelect.selectOption("gmail");
  assert.deepEqual(await authOptionValues(), ["oauth2", "bearer"]);
  await authSelect.selectOption("oauth2");
  await page.getByText(/guarda tokens OAuth2.*login\/callback interactivo/i).waitFor();

  await page.getByLabel("Nombre de conexión").fill("E2E API key");
  await appSelect.selectOption("http");
  assert.deepEqual(await authOptionValues(), ["none", "apiKey", "bearer", "basic", "customHeaders", "oauth2"]);
  await authSelect.selectOption("apiKey");
  await page.getByLabel("Nombre del header/query").fill("X-E2E-Key");
  await page.getByLabel("API key").fill(API_SECRET_1);
  await page.getByRole("button", { name: "Crear conexión" }).click();
  await page.locator(".connection-card").filter({ hasText: "E2E API key" }).waitFor();

  await page.getByLabel("Nombre de conexión").fill("E2E Bearer");
  await page.getByLabel("Tipo de autenticación").selectOption("bearer");
  await page.getByLabel("Bearer token").fill(BEARER_SECRET);
  await page.getByRole("button", { name: "Crear conexión" }).click();
  await page.locator(".connection-card").filter({ hasText: "E2E Bearer" }).waitFor();
  const connectionListBody = await (await page.request.get(absoluteUrl("/api/connections"))).text();
  assert.doesNotMatch(connectionListBody, new RegExp(`${API_SECRET_1}|${BEARER_SECRET}`));
  note("vault UI", "API-key and Bearer connections were created from manifest-driven UI without secrets in list API");

  await page.getByLabel("Nombre del nuevo escenario").fill("Fase 3 HTTP E2E");
  await page.getByRole("button", { name: "Crear", exact: true }).click();
  await page.getByLabel("Nombre del escenario").waitFor();
  const primaryScenarioId = new URL(page.url()).searchParams.get("scenario");
  assert.ok(primaryScenarioId);

  await page.getByRole("button", { name: /Make a request/ }).click();
  await page.getByRole("button", { name: /Merge data/ }).click();
  await page.waitForTimeout(250);
  await connectNodes("Manual trigger", "Make a request");
  await connectNodes("Make a request", "Merge data");

  await selectNode("Make a request");
  await page.getByLabel("Conexión del módulo").selectOption({ label: "E2E API key · apiKey" });
  await page.getByLabel("Method", { exact: true }).selectOption("POST");
  await page.getByLabel("URL", { exact: true }).fill(`${mockHttpUrl}/echo`);
  const queryField = page.getByLabel("Query params", { exact: true });
  await queryField.fill(JSON.stringify({ source: "{{1.name}}" }));
  await queryField.press("Tab");
  const bodyField = page.getByLabel("Body", { exact: true });
  await bodyField.fill(JSON.stringify({ inputName: "{{1.name}}", amount: "{{1.amount}}" }));
  await bodyField.press("Tab");
  await page.getByLabel("Response", { exact: true }).selectOption("json");

  const mergeNode = await selectNode("Merge data");
  assert.match(await mergeNode.getAttribute("class") ?? "", /\bselected\b/);
  assert.equal((await page.locator(".inspector-heading h3").textContent())?.trim(), "Merge data");
  const mergeAdvancedParameters = page.getByLabel("Parámetros JSON avanzados", { exact: true });
  await mergeAdvancedParameters.fill(JSON.stringify({
    echoed: "{{2.body.received.inputName}}",
    source: "{{2.body.query.source}}",
    httpStatus: "{{2.status}}",
  }, null, 2));

  const httpNode = await selectNode("Make a request");
  assert.match(await httpNode.getAttribute("class") ?? "", /\bselected\b/);
  assert.equal((await page.locator(".inspector-heading h3").textContent())?.trim(), "Make a request");
  assert.equal(await page.getByLabel("Conexión del módulo").inputValue(), (await page.getByLabel("Conexión del módulo").locator("option", { hasText: "E2E API key · apiKey" }).getAttribute("value")) ?? "");
  assert.equal(await page.getByLabel("Method", { exact: true }).inputValue(), "POST");
  assert.equal(await page.getByLabel("URL", { exact: true }).inputValue(), `${mockHttpUrl}/echo`);
  assert.deepEqual(JSON.parse(await page.getByLabel("Query params", { exact: true }).inputValue()), { source: "{{1.name}}" });
  assert.deepEqual(JSON.parse(await page.getByLabel("Body", { exact: true }).inputValue()), { inputName: "{{1.name}}", amount: "{{1.amount}}" });
  assert.equal(await page.getByLabel("Response", { exact: true }).inputValue(), "json");

  await selectNode("Merge data");
  assert.equal((await page.locator(".inspector-heading h3").textContent())?.trim(), "Merge data");
  assert.match(await page.getByLabel("Parámetros JSON avanzados", { exact: true }).inputValue(), /"echoed": "\{\{2\.body\.received\.inputName\}\}"/);
  await waitValid();
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v2" }).waitFor();
  await page.reload({ waitUntil: "networkidle" });
  await waitValid();
  note("HTTP blueprint", "dynamic HTTP fields, connectionId and mappings persisted through SQLite reload");

  await page.getByLabel("Input de Run once").fill(JSON.stringify({ name: "Ian", amount: 42 }));
  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByText("Success", { exact: true }).waitFor();
  const output = await page.locator(".run-result-column details").first().locator("pre").textContent();
  assert.match(output ?? "", /"echoed": "Ian"/);
  assert.match(output ?? "", /"source": "Ian"/);
  assert.equal(httpRequests.at(-1)?.apiKey, API_SECRET_1);
  assert.deepEqual(JSON.parse(httpRequests.at(-1)?.body ?? "{}"), { inputName: "Ian", amount: 42 });
  note("HTTP Run once", "vault auth reached local server and HTTP output fed a downstream mapping");

  await selectNode("Make a request");
  await page.getByRole("button", { name: "Nueva / editar conexión" }).click();
  const modal = page.getByRole("dialog", { name: "Gestionar conexiones" });
  const apiKeyCard = modal.locator(".connection-card").filter({ hasText: "E2E API key" });
  await apiKeyCard.getByRole("button", { name: "Editar" }).click();
  assert.equal(await modal.getByLabel("API key").inputValue(), "", "Edit UI must never refill an existing secret");
  await modal.getByLabel("Nombre de conexión").fill("E2E API key preserved");
  await modal.getByRole("button", { name: "Guardar conexión" }).click();
  await modal.locator(".connection-card").filter({ hasText: /E2E API key preserved.*r2/s }).waitFor();
  await modal.getByRole("button", { name: "Cerrar conexiones" }).click();
  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByText("Success", { exact: true }).waitFor();
  assert.equal(httpRequests.at(-1)?.apiKey, API_SECRET_1, "Blank secret edit must preserve the existing encrypted credential");

  await page.getByRole("button", { name: "Nueva / editar conexión" }).click();
  const editAgainModal = page.getByRole("dialog", { name: "Gestionar conexiones" });
  const preservedCard = editAgainModal.locator(".connection-card").filter({ hasText: "E2E API key preserved" });
  await preservedCard.getByRole("button", { name: "Editar" }).click();
  assert.equal(await editAgainModal.getByLabel("API key").inputValue(), "");
  await editAgainModal.getByLabel("API key").fill(API_SECRET_2);
  await editAgainModal.getByRole("button", { name: "Guardar conexión" }).click();
  await editAgainModal.locator(".connection-card").filter({ hasText: /E2E API key preserved.*r3/s }).waitFor();
  await editAgainModal.getByRole("button", { name: "Cerrar conexiones" }).click();
  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByText("Success", { exact: true }).waitFor();
  assert.equal(httpRequests.at(-1)?.apiKey, API_SECRET_2);
  note("editar conexión", "secret inputs stayed blank on edit, blank preserved the old secret, and a later encrypted replacement reused the same connectionId without modifying blueprint");

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar" }).click();
  const download = await downloadPromise;
  const exportPath = await download.path();
  assert.ok(exportPath);
  const exported = readFileSync(exportPath, "utf8");
  const vaultShape = /"(?:credentials|encrypted_payload|ciphertext|secretSettings|clientSecret|accessToken|refreshToken)"\s*:/;
  assert.doesNotMatch(exported, new RegExp(`${API_SECRET_1}|${API_SECRET_2}|${BEARER_SECRET}`));
  assert.doesNotMatch(exported, vaultShape);
  assert.match(exported, /"connectionId"/);
  const backendExportResponse = await page.request.get(absoluteUrl(`/api/scenarios/${primaryScenarioId}/export`));
  assert.equal(backendExportResponse.status(), 200);
  const backendExported = await backendExportResponse.text();
  assert.doesNotMatch(backendExported, new RegExp(`${API_SECRET_1}|${API_SECRET_2}|${BEARER_SECRET}`));
  assert.doesNotMatch(backendExported, vaultShape);
  assert.match(backendExported, /"connectionId"/);
  note("export seguro", "UI download and backend export contain connectionId but no plaintext secret, ciphertext or vault-shaped credential fields");

  await page.getByRole("button", { name: "Volver" }).click();
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  const primaryCard = page.locator(".scenario-card").filter({ hasText: "Fase 3 HTTP E2E" }).first();
  await primaryCard.getByRole("button", { name: "Duplicar" }).click();
  await page.getByLabel("Nombre del escenario").waitFor();
  await waitValid();
  await page.getByLabel("Input de Run once").fill(JSON.stringify({ name: "Ian", amount: 7 }));
  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByText("Success", { exact: true }).waitFor();
  assert.equal(httpRequests.at(-1)?.apiKey, API_SECRET_2);
  note("reuso en otro escenario", "duplicated scenario reused the same vault connection successfully");

  const targetDbPath = join(tempDir, "connector.sqlite");
  const targetDb = new DatabaseSync(targetDbPath);
  targetDb.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  targetDb.close();
  const dbConnection = await createConnectionApi({ name: "E2E SQLite", appId: "database", authType: "none", settings: { driver: "sqlite", filename: targetDbPath }, credentials: {} });
  const dbScenario = await createScenarioApi("E2E DB", {
    schemaVersion: "1.0",
    modules: [
      { id: "m1", number: 1, app: "core", module: "manual", kind: "trigger", enabled: true, parameters: {} },
      { id: "m2", number: 2, app: "database", module: "query", kind: "action", enabled: true, connectionId: dbConnection.id, parameters: { sql: "INSERT INTO notes(body) VALUES (?)", params: ["{{1.body}}"], mode: "run" } },
    ],
    connections: [{ id: "d1", from: "m1", to: "m2" }],
  });
  const dbRun = await runScenarioApi(dbScenario, { body: "SQLite E2E" });
  assert.equal(dbRun.outputBundles[0].changes, 1);
  const verifyDb = new DatabaseSync(targetDbPath);
  assert.equal(verifyDb.prepare("SELECT body FROM notes").get().body, "SQLite E2E");
  verifyDb.close();
  note("SQLite connector", "real local SQLite action executed through vault + engine");

  const smtpConnection = await createConnectionApi({
    name: "E2E SMTP", appId: "smtp", authType: "basic",
    settings: { host: "127.0.0.1", port: smtpAddress.port, secure: false, from: "from@local.test" },
    credentials: { username: "phase3", password: SMTP_SECRET },
  });
  const smtpScenario = await createScenarioApi("E2E SMTP", {
    schemaVersion: "1.0",
    modules: [
      { id: "s1", number: 1, app: "core", module: "manual", kind: "trigger", enabled: true, parameters: {} },
      { id: "s2", number: 2, app: "smtp", module: "send", kind: "action", enabled: true, connectionId: smtpConnection.id, parameters: { to: "to@local.test", subject: "Hola {{1.name}}", text: "SMTP E2E" } },
    ],
    connections: [{ id: "s-edge", from: "s1", to: "s2" }],
  });
  await runScenarioApi(smtpScenario, { name: "Ian" });
  assert.deepEqual(smtpAuth.at(-1), { username: "phase3", password: SMTP_SECRET });
  assert.match(smtpMessages.at(-1) ?? "", /Subject: Hola Ian/);
  note("SMTP connector", "real email was delivered to a local authenticated SMTP server");

  const allConnections = await (await page.request.get(absoluteUrl("/api/connections"))).text();
  assert.doesNotMatch(allConnections, new RegExp(`${API_SECRET_1}|${API_SECRET_2}|${BEARER_SECRET}|${SMTP_SECRET}`));
  if (databasePath) {
    for (const rawPath of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      if (!existsSync(rawPath)) continue;
      const bytes = readFileSync(rawPath);
      for (const secret of [API_SECRET_1, API_SECRET_2, BEARER_SECRET, SMTP_SECRET]) {
        assert.equal(bytes.includes(Buffer.from(secret, "utf8")), false, `Secret leaked into ${rawPath}`);
      }
    }
    note("inspección SQLite", "database/WAL/SHM contain no plaintext vault sentinels");
  }

  const executions = databasePath ? new DatabaseSync(databasePath, { readOnly: true }) : null;
  if (executions) {
    const rows = executions.prepare("SELECT input_json, output_json, error_json, steps_json FROM executions").all();
    const history = JSON.stringify(rows);
    assert.doesNotMatch(history, new RegExp(`${API_SECRET_1}|${API_SECRET_2}|${BEARER_SECRET}|${SMTP_SECRET}`));
    executions.close();
    note("historial redacted", "persisted executions contain no plaintext vault sentinels");
  }

  console.log("PHASE3_E2E_OK", JSON.stringify({ checks: evidence.length, primaryScenarioId, evidence }));
} finally {
  await browser.close();
  await new Promise((resolve) => httpServer.close(() => resolve()));
  await new Promise((resolve) => smtpServer.close(() => resolve()));
  rmSync(tempDir, { recursive: true, force: true });
}
