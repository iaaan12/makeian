import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";

const baseUrl = process.env.MAKEIAN_E2E_URL ?? "http://127.0.0.1:5173";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
const evidence = [];
const tempFiles = [];
let primaryScenarioId = null;

function note(step, detail) {
  evidence.push({ step, detail });
  console.log(`✓ ${step}: ${detail}`);
}

function absoluteUrl(path) {
  return new URL(path, `${baseUrl.replace(/\/$/, "")}/`).href;
}

function currentScenarioId() {
  const id = new URL(page.url()).searchParams.get("scenario");
  assert.ok(id, `Expected scenario id in URL, got ${page.url()}`);
  return id;
}

async function waitValid() {
  await page.getByText("Blueprint válido · listo para guardar/ejecutar").waitFor({ timeout: 10_000 });
}

async function waitDirty() {
  await page.getByText("Cambios sin guardar", { exact: true }).waitFor({ timeout: 10_000 });
}

async function connectNodes(sourceText, targetText) {
  const source = page.locator(".react-flow__node").filter({ hasText: sourceText }).first();
  const target = page.locator(".react-flow__node").filter({ hasText: targetText }).first();
  await source.locator(".react-flow__handle.source").dragTo(target.locator(".react-flow__handle.target"), { force: true });
}

async function selectNode(text, nth = 0) {
  const locator = page.locator(".react-flow__node").filter({ hasText: text }).nth(nth);
  await locator.click();
  return locator;
}

async function selectEdge(nth = 0) {
  const edge = page.locator(".react-flow__edge").nth(nth);
  const interaction = edge.locator(".react-flow__edge-interaction");
  if (await interaction.count()) await interaction.click({ force: true });
  else await edge.locator(".react-flow__edge-path").click({ force: true });
  await page.getByRole("button", { name: "Eliminar conexión" }).waitFor();
  await page.waitForFunction((index) => {
    const edgeElement = document.querySelectorAll(".react-flow__edge")[index];
    return edgeElement?.classList.contains("selected") ?? false;
  }, nth);
  return edge;
}

async function discardWithReload(targetPage = page) {
  const acceptDiscard = async (dialog) => dialog.accept();
  targetPage.on("dialog", acceptDiscard);
  try {
    await targetPage.reload({ waitUntil: "networkidle" });
  } finally {
    targetPage.off("dialog", acceptDiscard);
  }
  await targetPage.getByLabel("Nombre del escenario").waitFor({ timeout: 10_000 });
}

async function readScenario(id = currentScenarioId()) {
  const response = await page.request.get(absoluteUrl(`/api/scenarios/${id}`));
  assert.equal(response.status(), 200);
  return response.json();
}

async function snapshotScenarioState() {
  const response = await page.request.get(absoluteUrl("/api/scenarios"));
  assert.equal(response.status(), 200);
  const summaries = await response.json();
  const records = [];
  for (const summary of summaries) {
    const detailResponse = await page.request.get(absoluteUrl(`/api/scenarios/${summary.id}`));
    assert.equal(detailResponse.status(), 200);
    records.push(await detailResponse.json());
  }
  return records.sort((left, right) => left.id.localeCompare(right.id));
}

async function dragNode(text, dx, dy) {
  const node = page.locator(".react-flow__node").filter({ hasText: text }).first();
  const box = await node.boundingBox();
  assert.ok(box, `Node ${text} has no bounding box`);
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + dx, startY + dy, { steps: 8 });
  await page.mouse.up();
}

async function historyAttempt(direction, decision) {
  let prompt = null;
  page.once("dialog", async (dialog) => {
    prompt = dialog.message();
    if (decision === "accept") await dialog.accept();
    else await dialog.dismiss();
  });
  await page.evaluate((requestedDirection) => {
    if (requestedDirection === "back") window.history.back();
    else window.history.forward();
  }, direction);
  await page.waitForTimeout(350);
  assert.match(prompt ?? "", /cambios sin guardar/i);
}

async function updateSelectedParameters(mutator) {
  const field = page.getByLabel("Parámetros JSON");
  const current = JSON.parse(await field.inputValue());
  const next = mutator(current);
  await field.fill(JSON.stringify(next, null, 2));
}

try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  assert.equal(await page.locator(".scenario-card").count(), 0);
  note("inicio", "lista vacía cargada desde SQLite aislado");

  await page.getByLabel("Nombre del nuevo escenario").fill("Fase 2 E2E");
  await page.getByRole("button", { name: "Crear", exact: true }).click();
  await page.getByLabel("Nombre del escenario").waitFor();
  await page.locator(".version-pill:not(.revision-pill)").waitFor();
  primaryScenarioId = currentScenarioId();
  assert.equal(await page.locator(".version-pill:not(.revision-pill)").textContent(), "v1");
  assert.equal(await page.locator(".revision-pill").textContent(), "r1");
  assert.equal(await page.locator(".react-flow__node").count(), 1);
  note("crear", "escenario v1 creado desde UI con trigger del AppRegistry");

  const appsResponse = await page.request.get(absoluteUrl("/api/apps"));
  assert.equal(appsResponse.status(), 200);
  const manifests = await appsResponse.json();
  const manifestModulePairs = manifests.flatMap((app) => app.modules
    .filter((module) => ["trigger", "action", "search"].includes(module.kind))
    .map((module) => `${app.id}:${module.id}`))
    .sort();
  const palettePairs = (await page.locator(".palette-item").evaluateAll((elements) => elements.map((element) => (
    `${element.getAttribute("data-app-id")}:${element.getAttribute("data-module-id")}`
  )))).sort();
  assert.deepEqual(palettePairs, manifestModulePairs);
  assert.ok(manifests.some((app) => app.id === "gmail"));
  assert.ok(manifests.some((app) => app.id === "shopify"));
  const clickableManifestModules = manifests.flatMap((app) => app.modules
    .filter((module) => ["action", "search"].includes(module.kind))
    .map((module) => ({ appId: app.id, moduleId: module.id })));
  for (const { appId, moduleId } of clickableManifestModules) {
    const paletteItem = page.locator(`.palette-item[data-app-id="${appId}"][data-module-id="${moduleId}"]`);
    assert.equal(await paletteItem.count(), 1, `Missing palette item ${appId}:${moduleId}`);
    const nodeCountBefore = await page.locator(".react-flow__node").count();
    await paletteItem.click();
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length === count + 1, nodeCountBefore);
    const createdNode = page.locator(`.scenario-node[data-app-id="${appId}"][data-module-id="${moduleId}"]`);
    assert.equal(await createdNode.count(), 1, `Palette click ${appId}:${moduleId} created a different app/module pair`);
    await createdNode.click();
    await page.getByRole("button", { name: "Eliminar módulo" }).click();
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length === count, nodeCountBefore);
  }
  note("palette metadata", "palette coincide con /api/apps y cada action/search crea exactamente el app/module indicado por sus IDs");

  await page.getByRole("button", { name: /Compose data/ }).click();
  await page.getByRole("button", { name: /Merge data/ }).click();
  assert.equal(await page.locator(".react-flow__node").count(), 3);
  await page.waitForTimeout(350);

  await connectNodes("Manual trigger", "Compose data");
  await connectNodes("Compose data", "Merge data");
  assert.equal(await page.locator(".react-flow__edge").count(), 2);
  await selectNode("Compose data");
  await page.getByLabel("Parámetros JSON").fill(JSON.stringify({
    greeting: "Hola {{1.name}}",
    sourceAmount: "{{1.amount}}",
  }, null, 2));
  await selectNode("Merge data");
  await page.getByLabel("Parámetros JSON").fill(JSON.stringify({
    summary: "{{2.greeting}} | monto={{1.amount}}",
    previous: "{{2}}",
  }, null, 2));
  await waitValid();
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v2" }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: "r2" }).waitFor();
  note("editar y guardar", "3 módulos conectados + mappings persistidos como versión 2");

  const beforeDrag = await readScenario(primaryScenarioId);
  const beforePosition = beforeDrag.blueprint.modules.find((module) => module.number === 2).position;
  await dragNode("Compose data", 135, 70);
  await waitDirty();
  await waitValid();
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v3" }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: "r3" }).waitFor();
  const afterDrag = await readScenario(primaryScenarioId);
  const persistedPosition = afterDrag.blueprint.modules.find((module) => module.number === 2).position;
  assert.notDeepEqual(persistedPosition, beforePosition);
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v3" }).waitFor();
  await waitValid();
  const afterReload = await readScenario(primaryScenarioId);
  assert.deepEqual(afterReload.blueprint.modules.find((module) => module.number === 2).position, persistedPosition);
  assert.equal(await page.locator(".react-flow__node").count(), 3);
  note("posición persistida", "drag de nodo quedó en SQLite y reapareció tras reload");

  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByText("Success", { exact: true }).waitFor();
  const finalOutputText = await page.locator(".run-result-column details").first().locator("pre").textContent();
  assert.match(finalOutputText ?? "", /Hola Ian \| monto=42/);
  assert.ok(await page.getByText("Módulo 1", { exact: true }).count());
  assert.ok(await page.getByText("Módulo 2", { exact: true }).count());
  assert.ok(await page.getByText("Módulo 3", { exact: true }).count());
  note("run once", "engine real devolvió Success, output final y pasos 1/2/3 con input-output");

  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, revision: "segunda edición" }));
  await waitValid();
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v4" }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: "r4" }).waitFor();
  note("versionado", "segunda modificación persistida incrementó v3 → v4");

  await page.getByLabel("Nombre del escenario").fill("Fase 2 E2E renombrado");
  await page.getByRole("button", { name: "Renombrar" }).click();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "Renombrar");
    return button instanceof HTMLButtonElement && button.disabled;
  });
  const activeToggle = page.locator(".editor-toolbar .switch-label input[type=checkbox]");
  await page.locator(".revision-pill").filter({ hasText: "r5" }).waitFor();
  await activeToggle.click();
  await page.waitForFunction(() => {
    const input = document.querySelector(".editor-toolbar .switch-label input[type=checkbox]");
    return input instanceof HTMLInputElement && input.checked;
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.getByLabel("Nombre del escenario").waitFor();
  assert.equal(await page.getByLabel("Nombre del escenario").inputValue(), "Fase 2 E2E renombrado");
  assert.equal(await activeToggle.isChecked(), true);
  assert.equal(await page.locator(".version-pill:not(.revision-pill)").textContent(), "v4");
  assert.equal(await page.locator(".revision-pill").textContent(), "r6");
  note("metadata", "rename + active incrementaron revision sin crear otra versión de blueprint");

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar" }).click();
  const download = await downloadPromise;
  const exportedPath = await download.path();
  assert.ok(exportedPath);
  const exportedBlueprint = JSON.parse(await readFile(exportedPath, "utf8"));
  assert.equal(exportedBlueprint.modules.length, 3);
  assert.equal(exportedBlueprint.connections.length, 2);
  note("export", "blueprint JSON guardado descargó 3 módulos y 2 conexiones");

  // Build real history entries: list -> scenario -> list. Going back leaves a forward entry.
  await page.getByRole("button", { name: "Volver" }).click();
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  await page.evaluate(() => window.history.back());
  await page.getByLabel("Nombre del escenario").waitFor();
  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, historyForwardDraft: true }));
  await waitValid();
  await historyAttempt("forward", "dismiss");
  assert.ok(new URL(page.url()).searchParams.get("scenario"));
  assert.equal(JSON.parse(await page.getByLabel("Parámetros JSON").inputValue()).historyForwardDraft, true);
  await historyAttempt("forward", "accept");
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  note("Forward con draft", "cancelar restauró editor+draft; aceptar navegó a lista sin loop/doble prompt");

  const mainCard = page.locator(".scenario-card").filter({ hasText: "Fase 2 E2E renombrado" }).first();
  await mainCard.locator(".card-open").click();
  await page.getByLabel("Nombre del escenario").waitFor();
  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, historyBackDraft: true }));
  await waitValid();
  await historyAttempt("back", "dismiss");
  assert.ok(new URL(page.url()).searchParams.get("scenario"));
  assert.equal(JSON.parse(await page.getByLabel("Parámetros JSON").inputValue()).historyBackDraft, true);
  await historyAttempt("back", "accept");
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  await page.locator(".scenario-card").filter({ hasText: "Fase 2 E2E renombrado" }).first().locator(".card-open").click();
  await page.getByLabel("Nombre del escenario").waitFor();
  await waitValid();
  note("Back con draft", "cancelar conservó entrada/draft; aceptar salió y el dirtyGuard se limpió al remontar");

  await page.getByRole("button", { name: "Volver" }).click();
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles(exportedPath);
  await page.getByLabel("Nombre del escenario").waitFor();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v1" }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: "r1" }).waitFor();
  assert.equal(await page.locator(".react-flow__node").count(), 3);
  note("import válido", "blueprint exportado se importó como escenario nuevo y reabrió en v1");

  await page.getByRole("button", { name: "Volver" }).click();
  const importedCard = page.locator(".scenario-card").filter({ hasText: /importado/ }).first();
  await importedCard.getByRole("button", { name: "Duplicar" }).click();
  await page.getByLabel("Nombre del escenario").waitFor();
  assert.match(await page.getByLabel("Nombre del escenario").inputValue(), /copia$/);
  assert.equal(await page.locator(".editor-toolbar .switch-label input[type=checkbox]").isChecked(), false);
  assert.equal(await page.locator(".revision-pill").textContent(), "r1");
  note("duplicar", "copia nueva v1 e inactiva creada desde la UI");

  // Real two-view concurrency: revision protects metadata and blueprint writes independently of currentVersion.
  const concurrentScenarioId = currentScenarioId();
  const secondPage = await browser.newPage({ acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
  await secondPage.goto(`${baseUrl.replace(/\/$/, "")}/?scenario=${encodeURIComponent(concurrentScenarioId)}`, { waitUntil: "networkidle" });
  await secondPage.getByLabel("Nombre del escenario").waitFor();
  assert.equal(await secondPage.locator(".revision-pill").textContent(), "r1");

  await page.getByLabel("Nombre del escenario").fill("Concurrent rename A");
  await page.getByRole("button", { name: "Renombrar" }).click();
  await page.locator(".revision-pill").filter({ hasText: "r2" }).waitFor();
  await secondPage.getByLabel("Nombre del escenario").fill("Concurrent rename B");
  await secondPage.getByRole("button", { name: "Renombrar" }).click();
  await secondPage.getByText(/API 409:.*expected r1, current is r2/).waitFor();
  assert.equal(await secondPage.getByLabel("Nombre del escenario").inputValue(), "Concurrent rename B");
  assert.equal(await secondPage.locator(".revision-pill").textContent(), "r1");
  const renameWinner = await readScenario(concurrentScenarioId);
  assert.equal(renameWinner.name, "Concurrent rename A");
  assert.equal(renameWinner.revision, 2);
  assert.equal(renameWinner.currentVersion, 1);
  note("dos renames concurrentes", "primera vista ganó r1→r2; segunda recibió 409 y conservó su draft local");
  await secondPage.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload(secondPage);
  await secondPage.locator(".revision-pill").filter({ hasText: "r2" }).waitFor();

  await page.getByLabel("Nombre del escenario").fill("Rename beats active");
  await page.getByRole("button", { name: "Renombrar" }).click();
  await page.locator(".revision-pill").filter({ hasText: "r3" }).waitFor();
  const secondActive = secondPage.locator(".editor-toolbar .switch-label input[type=checkbox]");
  await secondActive.click();
  await secondPage.getByText(/API 409:.*expected r2, current is r3/).waitFor();
  assert.equal(await secondActive.isChecked(), false);
  const renameVsActiveWinner = await readScenario(concurrentScenarioId);
  assert.equal(renameVsActiveWinner.name, "Rename beats active");
  assert.equal(renameVsActiveWinner.active, false);
  assert.equal(renameVsActiveWinner.revision, 3);
  assert.equal(renameVsActiveWinner.currentVersion, 1);
  note("rename vs active", "rename ganó y active stale recibió 409 sin perder metadata");
  await secondPage.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload(secondPage);
  await secondPage.locator(".revision-pill").filter({ hasText: "r3" }).waitFor();

  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, saveBeatsRename: "writer-main" }));
  await waitValid();
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v2" }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: "r4" }).waitFor();
  await secondPage.getByLabel("Nombre del escenario").fill("Stale rename after save");
  await secondPage.getByRole("button", { name: "Renombrar" }).click();
  await secondPage.getByText(/API 409:.*expected r3, current is r4/).waitFor();
  const saveVsRenameWinner = await readScenario(concurrentScenarioId);
  assert.equal(saveVsRenameWinner.revision, 4);
  assert.equal(saveVsRenameWinner.currentVersion, 2);
  assert.equal(saveVsRenameWinner.name, "Rename beats active");
  assert.equal(saveVsRenameWinner.blueprint.modules.find((module) => module.number === 3).parameters.saveBeatsRename, "writer-main");
  note("save vs rename", "blueprint save ganó r3→r4/v2; rename stale recibió 409");
  await secondPage.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload(secondPage);
  await secondPage.locator(".revision-pill").filter({ hasText: "r4" }).waitFor();

  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, twoSaveWinner: "main" }));
  await waitValid();
  const secondMerge = secondPage.locator(".react-flow__node").filter({ hasText: "Merge data" }).first();
  await secondMerge.click();
  const secondParams = JSON.parse(await secondPage.getByLabel("Parámetros JSON").inputValue());
  await secondPage.getByLabel("Parámetros JSON").fill(JSON.stringify({ ...secondParams, twoSaveWinner: "second" }, null, 2));
  await secondPage.getByText("Blueprint válido · listo para guardar/ejecutar").waitFor();
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: "v3" }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: "r5" }).waitFor();
  await secondPage.getByRole("button", { name: "Guardar", exact: true }).click();
  await secondPage.getByText(/API 409:.*expected r4, current is r5/).waitFor();
  assert.equal(await secondPage.getByText("Cambios sin guardar", { exact: true }).count(), 1);
  const twoSaveWinner = await readScenario(concurrentScenarioId);
  assert.equal(twoSaveWinner.revision, 5);
  assert.equal(twoSaveWinner.currentVersion, 3);
  assert.equal(twoSaveWinner.blueprint.modules.find((module) => module.number === 3).parameters.twoSaveWinner, "main");
  note("dos saves concurrentes", "primer save ganó r4→r5/v3; segundo recibió 409 y conservó su draft");
  await secondPage.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload(secondPage);
  await secondPage.locator(".revision-pill").filter({ hasText: "r5" }).waitFor();

  const delayedRename = "Delayed rename winner";
  await page.getByLabel("Nombre del escenario").fill(delayedRename);
  let delayedMetadataStartedResolve;
  let releaseDelayedMetadataResolve;
  const delayedMetadataStarted = new Promise((resolve) => { delayedMetadataStartedResolve = resolve; });
  const releaseDelayedMetadata = new Promise((resolve) => { releaseDelayedMetadataResolve = resolve; });
  await page.route("**/api/scenarios/*", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && (request.postData() ?? "").includes(delayedRename)) {
      const response = await route.fetch();
      delayedMetadataStartedResolve();
      await releaseDelayedMetadata;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Renombrar" }).click();
  await delayedMetadataStarted;
  await secondPage.locator(".editor-toolbar .switch-label input[type=checkbox]").click();
  await secondPage.getByText(/API 409:.*expected r5, current is r6/).waitFor();
  releaseDelayedMetadataResolve();
  await page.locator(".revision-pill").filter({ hasText: "r6" }).waitFor();
  await page.unroute("**/api/scenarios/*");
  const delayedWinner = await readScenario(concurrentScenarioId);
  assert.equal(delayedWinner.name, delayedRename);
  assert.equal(delayedWinner.active, false);
  assert.equal(delayedWinner.revision, 6);
  assert.equal(delayedWinner.currentVersion, 3);
  note("respuesta metadata tardía", "rename ya committed r5→r6; active iniciada desde vista r5 recibió 409 y el winner no se perdió");
  await secondPage.close();

  // Save race: backend commits the PATCH, but the response is held. Every blueprint mutation control must be locked.
  await waitValid();
  const slowSaveBefore = await readScenario();
  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, slowSaveMarker: "held-response" }));
  await waitValid();
  let saveStartedResolve;
  let releaseSaveResolve;
  const saveStarted = new Promise((resolve) => { saveStartedResolve = resolve; });
  const releaseSave = new Promise((resolve) => { releaseSaveResolve = resolve; });
  await page.route("**/api/scenarios/*", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && (request.postData() ?? "").includes("slowSaveMarker")) {
      const response = await route.fetch();
      saveStartedResolve();
      await releaseSave;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await saveStarted;
  await page.getByRole("button", { name: "Guardando…" }).waitFor();
  assert.equal(await page.getByLabel("Parámetros JSON").isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: /Compose data/ }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Volver" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Exportar" }).isDisabled(), true);
  releaseSaveResolve();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: `v${slowSaveBefore.currentVersion + 1}` }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: `r${slowSaveBefore.revision + 1}` }).waitFor();
  await page.unroute("**/api/scenarios/*");
  assert.equal(await page.getByText("Cambios sin guardar", { exact: true }).count(), 0);
  await page.reload({ waitUntil: "networkidle" });
  await selectNode("Merge data");
  assert.equal(JSON.parse(await page.getByLabel("Parámetros JSON").inputValue()).slowSaveMarker, "held-response");
  note("Save lento", "PATCH retenido bloqueó mutaciones y el snapshot quedó persistido/limpio al responder");

  // Metadata race: a delayed rename response must lock blueprint mutations so it cannot later regress a Save result.
  const metadataName = `${await page.getByLabel("Nombre del escenario").inputValue()} metadata`;
  await page.getByLabel("Nombre del escenario").fill(metadataName);
  let metadataStartedResolve;
  let releaseMetadataResolve;
  const metadataStarted = new Promise((resolve) => { metadataStartedResolve = resolve; });
  const releaseMetadata = new Promise((resolve) => { releaseMetadataResolve = resolve; });
  await page.route("**/api/scenarios/*", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && (request.postData() ?? "").includes(metadataName)) {
      const response = await route.fetch();
      metadataStartedResolve();
      await releaseMetadata;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Renombrar" }).click();
  await metadataStarted;
  assert.equal(await page.getByLabel("Parámetros JSON").isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  assert.equal(await page.locator(".editor-toolbar .switch-label input[type=checkbox]").isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: /Compose data/ }).isDisabled(), true);
  releaseMetadataResolve();
  await page.locator(".revision-pill").filter({ hasText: `r${slowSaveBefore.revision + 2}` }).waitFor();
  assert.equal(await page.getByLabel("Nombre del escenario").inputValue(), metadataName);
  await page.unroute("**/api/scenarios/*");
  assert.equal(await page.locator(".version-pill:not(.revision-pill)").textContent(), `v${slowSaveBefore.currentVersion + 1}`);
  assert.equal(await page.locator(".revision-pill").textContent(), `r${slowSaveBefore.revision + 2}`);
  note("metadata lenta", "rename retenido bloqueó Save/edición y no pudo regredir la versión visible");

  // Stale validation: hold an older valid response while a newer invalid draft is validated normally.
  await waitValid();
  let validationStartedResolve;
  let releaseValidationResolve;
  const validationStarted = new Promise((resolve) => { validationStartedResolve = resolve; });
  const releaseValidation = new Promise((resolve) => { releaseValidationResolve = resolve; });
  await page.route("**/api/blueprints/validate", async (route) => {
    const body = route.request().postData() ?? "";
    if (body.includes("oldValidationMarker")) {
      const response = await route.fetch();
      validationStartedResolve();
      await releaseValidation;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await updateSelectedParameters((parameters) => ({ ...parameters, oldValidationMarker: true }));
  await validationStarted;
  await page.getByLabel("Parámetros JSON").fill('{"bad":"{{99.value}}"}');
  await page.locator(".validation-strip").getByText(/references unknown module number 99/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  releaseValidationResolve();
  await page.waitForTimeout(350);
  assert.equal(await page.locator(".validation-strip").getByText(/references unknown module number 99/).count(), 1);
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  await page.unroute("**/api/blueprints/validate");
  note("validación fuera de orden", "respuesta válida vieja no habilitó Save sobre draft posterior inválido");

  await discardWithReload();
  await waitValid();

  // React Flow controlled edges: selection must survive parent control so keyboard deletion works.
  assert.equal(await page.locator(".react-flow__edge").count(), 2);
  await selectEdge(0);
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => document.querySelectorAll(".react-flow__edge").length === 1);
  note("edge Delete", "edge seleccionada se eliminó realmente con Delete");
  await discardWithReload();
  await waitValid();

  await selectEdge(0);
  await page.keyboard.press("Backspace");
  await page.waitForFunction(() => document.querySelectorAll(".react-flow__edge").length === 1);
  note("edge Backspace", "edge seleccionada se eliminó realmente con Backspace");
  await discardWithReload();
  await waitValid();

  await selectEdge(0);
  await page.getByRole("button", { name: "Eliminar conexión" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".react-flow__edge").length === 1);
  note("edge desde UI", "inspector de conexión eliminó la edge seleccionada");
  await discardWithReload();
  await waitValid();

  // Late save failure must not mark the draft clean or advance the visible version.
  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, lateSaveFailureMarker: true }));
  await waitValid();
  const versionBeforeFailedSave = await page.locator(".version-pill:not(.revision-pill)").textContent();
  await page.route("**/api/scenarios/*", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && (request.postData() ?? "").includes("lateSaveFailureMarker")) {
      await new Promise((resolve) => setTimeout(resolve, 450));
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "PATCH tardío simulado" }) });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.getByRole("button", { name: "Guardando…" }).waitFor();
  await page.getByText(/API 500: PATCH tardío simulado/).waitFor();
  assert.equal(await page.locator(".version-pill:not(.revision-pill)").textContent(), versionBeforeFailedSave);
  assert.equal(await page.getByText("Cambios sin guardar", { exact: true }).count(), 1);
  await page.unroute("**/api/scenarios/*");
  note("Save 5xx tardío", "error tardío dejó versión intacta y draft todavía sucio");
  await page.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload();
  await waitValid();

  // Optimistic concurrency for Save: another writer advances the version before this draft is saved.
  await selectNode("Merge data");
  await updateSelectedParameters((parameters) => ({ ...parameters, staleSaveMarker: "local-draft" }));
  await waitValid();
  const staleSaveScenarioId = currentScenarioId();
  const staleSaveRecord = await readScenario(staleSaveScenarioId);
  const staleSaveVersion = staleSaveRecord.currentVersion;
  const staleSaveRevision = staleSaveRecord.revision;
  const externalSaveBlueprint = JSON.parse(JSON.stringify(staleSaveRecord.blueprint));
  externalSaveBlueprint.modules.find((module) => module.number === 3).parameters.externalWriterMarker = true;
  const concurrentSave = await page.request.patch(absoluteUrl(`/api/scenarios/${staleSaveScenarioId}`), {
    data: { blueprint: externalSaveBlueprint, expectedRevision: staleSaveRevision },
  });
  assert.equal(concurrentSave.status(), 200);
  const concurrentSaveWinner = await concurrentSave.json();
  assert.equal(concurrentSaveWinner.currentVersion, staleSaveVersion + 1);
  assert.equal(concurrentSaveWinner.revision, staleSaveRevision + 1);
  await page.route("**/api/scenarios/*", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && (request.postData() ?? "").includes("staleSaveMarker")) {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 450));
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await page.getByRole("button", { name: "Guardando…" }).waitFor();
  await page.getByText(new RegExp(`API 409:.*expected r${staleSaveRevision}, current is r${staleSaveRevision + 1}`)).waitFor();
  await page.unroute("**/api/scenarios/*");
  assert.equal(await page.locator(".version-pill:not(.revision-pill)").textContent(), `v${staleSaveVersion}`);
  assert.equal(await page.locator(".revision-pill").textContent(), `r${staleSaveRevision}`);
  assert.equal(await page.getByText("Cambios sin guardar", { exact: true }).count(), 1);
  const concurrentWinner = await readScenario(staleSaveScenarioId);
  assert.equal(concurrentWinner.currentVersion, staleSaveVersion + 1);
  assert.equal(concurrentWinner.revision, staleSaveRevision + 1);
  assert.equal(concurrentWinner.blueprint.modules.find((module) => module.number === 3).parameters.externalWriterMarker, true);
  assert.equal(concurrentWinner.blueprint.modules.find((module) => module.number === 3).parameters.staleSaveMarker, undefined);
  note("Save version race", "PATCH stale recibió 409, conservó draft local sucio y no pisó al writer concurrente");
  await page.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: `v${staleSaveVersion + 1}` }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: `r${staleSaveRevision + 1}` }).waitFor();
  await waitValid();

  // A stale view must export exactly its visible saved blueprint, and stale metadata writes must conflict.
  const metadataRaceScenarioId = currentScenarioId();
  const metadataRaceRecord = await readScenario(metadataRaceScenarioId);
  const metadataRaceVersion = metadataRaceRecord.currentVersion;
  const metadataRaceRevision = metadataRaceRecord.revision;
  const metadataExternalBlueprint = JSON.parse(JSON.stringify(metadataRaceRecord.blueprint));
  metadataExternalBlueprint.modules.find((module) => module.number === 3).parameters.metadataExternalMarker = "newer-backend";
  const metadataExternalUpdate = await page.request.patch(absoluteUrl(`/api/scenarios/${metadataRaceScenarioId}`), {
    data: { blueprint: metadataExternalBlueprint, expectedRevision: metadataRaceRevision },
  });
  assert.equal(metadataExternalUpdate.status(), 200);
  const metadataExternalWinner = await metadataExternalUpdate.json();
  assert.equal(metadataExternalWinner.currentVersion, metadataRaceVersion + 1);
  assert.equal(metadataExternalWinner.revision, metadataRaceRevision + 1);

  const staleExportPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar" }).click();
  const staleExport = await staleExportPromise;
  const staleExportPath = await staleExport.path();
  assert.ok(staleExportPath);
  const staleExportBlueprint = JSON.parse(await readFile(staleExportPath, "utf8"));
  assert.equal(
    staleExportBlueprint.modules.find((module) => module.number === 3).parameters.metadataExternalMarker,
    undefined,
  );
  assert.deepEqual(staleExportBlueprint, metadataRaceRecord.blueprint);
  note("Export version-safe", "vista stale exportó exactamente su canvas vN, no el latest vN+1 silencioso");

  const staleRenameValue = `${await page.getByLabel("Nombre del escenario").inputValue()} stale`;
  await page.getByLabel("Nombre del escenario").fill(staleRenameValue);
  await page.getByRole("button", { name: "Renombrar" }).click();
  await page.getByText(new RegExp(`API 409:.*expected r${metadataRaceRevision}, current is r${metadataRaceRevision + 1}`)).waitFor();
  assert.equal(await page.locator(".version-pill:not(.revision-pill)").textContent(), `v${metadataRaceVersion}`);
  assert.equal(await page.locator(".revision-pill").textContent(), `r${metadataRaceRevision}`);
  await selectNode("Merge data");
  assert.equal(
    JSON.parse(await page.getByLabel("Parámetros JSON").inputValue()).metadataExternalMarker,
    undefined,
  );
  note("metadata version race", "Rename stale recibió 409 sin adoptar vN+1 sobre un canvas vN");
  await page.getByRole("button", { name: "Cerrar" }).click();
  await discardWithReload();
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: `v${metadataRaceVersion + 1}` }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: `r${metadataRaceRevision + 1}` }).waitFor();
  await waitValid();
  await selectNode("Merge data");
  assert.equal(
    JSON.parse(await page.getByLabel("Parámetros JSON").inputValue()).metadataExternalMarker,
    "newer-backend",
  );

  // Run version race: external update makes the editor stale. Backend rejects before execution with 409.
  const staleScenarioId = currentScenarioId();
  const staleRecord = await readScenario(staleScenarioId);
  const visibleVersion = staleRecord.currentVersion;
  const visibleRevision = staleRecord.revision;
  const externalUpdate = await page.request.patch(absoluteUrl(`/api/scenarios/${staleScenarioId}`), {
    data: { blueprint: staleRecord.blueprint, expectedRevision: visibleRevision },
  });
  assert.equal(externalUpdate.status(), 200);
  const externallyUpdated = await externalUpdate.json();
  assert.equal(externallyUpdated.currentVersion, visibleVersion + 1);
  assert.equal(externallyUpdated.revision, visibleRevision + 1);
  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByText(new RegExp(`API 409:.*expected v${visibleVersion}, current is v${visibleVersion + 1}`)).waitFor();
  assert.equal(await page.getByText("Success", { exact: true }).count(), 0);
  note("Run version race", "backend rechazó con 409 una versión visible obsoleta y no ejecutó silenciosamente otra");
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".version-pill:not(.revision-pill)").filter({ hasText: `v${visibleVersion + 1}` }).waitFor();
  await page.locator(".revision-pill").filter({ hasText: `r${visibleRevision + 1}` }).waitFor();
  await waitValid();

  // Delayed Run 500 must not leave a stale success result.
  await page.route("**/api/scenarios/*/run", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 450));
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "Fallo E2E tardío simulado" }) });
  });
  await page.getByRole("button", { name: /Ejecutar/ }).click();
  await page.getByRole("button", { name: "Ejecutando…" }).waitFor();
  assert.equal(await page.getByLabel("Parámetros JSON").isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: /Compose data/ }).isDisabled(), true);
  await page.getByText(/API 500: Fallo E2E tardío simulado/).waitFor();
  assert.equal(await page.getByText("Success", { exact: true }).count(), 0);
  await page.unroute("**/api/scenarios/*/run");
  note("Run 5xx tardío", "error tardío quedó visible sin falso estado Success");

  await selectNode("Merge data");
  await page.getByLabel("Parámetros JSON").fill('{"bad":"{{99.value}}"}');
  await page.locator(".validation-strip").getByText(/references unknown module number 99/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  note("mapping inválido", "{{99.value}} quedó visible como inválido y Save bloqueado");

  await discardWithReload();
  await waitValid();
  assert.doesNotMatch(await page.getByLabel("Parámetros JSON").inputValue(), /99\.value/);
  note("refresh sucio", "refresh con confirmación descartó draft y recargó versión persistida");

  await page.getByRole("button", { name: /Compose data/ }).click();
  await page.getByText(/not reachable from the trigger/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  const composeNodes = page.locator(".react-flow__node").filter({ hasText: "Compose data" });
  await composeNodes.nth(1).click();
  await page.keyboard.press("Delete");
  await waitValid();
  note("nodo desconectado", "nodo sin ruta se detectó; eliminarlo devolvió el draft a válido");

  await connectNodes("Merge data", "Compose data");
  await page.getByText(/contains a cycle/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  note("ciclo", "ciclo dibujado en React Flow fue rechazado visiblemente por backend");
  await discardWithReload();
  await waitValid();

  await selectNode("Compose data");
  const moduleToggle = page.locator(".inspector-heading .switch-label input[type=checkbox]");
  await moduleToggle.click();
  await page.locator(".validation-strip").getByText(/references disabled module 2/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  await moduleToggle.click();
  await waitValid();
  note("módulo deshabilitado", "dependencia hacia módulo disabled se mostró y bloqueó Save");

  while (await page.locator(".react-flow__node").count()) {
    await page.locator(".react-flow__node").first().click();
    await page.keyboard.press("Delete");
  }
  await page.getByText("Blueprint inválido", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Guardar", exact: true }).isDisabled(), true);
  note("escenario vacío", "0 nodos queda como draft inválido y no puede persistirse");
  await discardWithReload();
  await waitValid();

  await page.getByRole("button", { name: "Volver" }).click();
  await page.getByRole("heading", { name: "Makeian" }).waitFor();
  const importInput = page.locator('input[type="file"]');
  const badJsonPath = join(tmpdir(), `makeian-bad-${Date.now()}.json`);
  const badBlueprintPath = join(tmpdir(), `makeian-bad-blueprint-${Date.now()}.json`);
  tempFiles.push(badJsonPath, badBlueprintPath);
  const scenarioStateBeforeBadImports = await snapshotScenarioState();
  await writeFile(badJsonPath, '{"schemaVersion":', "utf8");
  await importInput.setInputFiles(badJsonPath);
  await page.getByText("El archivo no contiene JSON válido").waitFor();
  assert.deepEqual(await snapshotScenarioState(), scenarioStateBeforeBadImports);
  note("import JSON malformado", "error local visible sin crear escenario");

  await writeFile(badBlueprintPath, "{}", "utf8");
  await importInput.setInputFiles(badBlueprintPath);
  await page.getByText(/API 400:/).waitFor();
  assert.deepEqual(await snapshotScenarioState(), scenarioStateBeforeBadImports);
  note("backend 400", "JSON sintácticamente válido pero blueprint inválido mostró API 400");

  // External writers used during concurrency checks advanced this scenario; reload the list before a guarded DELETE.
  await page.reload({ waitUntil: "networkidle" });
  const duplicateCurrent = await readScenario(concurrentScenarioId);
  const duplicateCard = page.locator(".scenario-card").filter({ hasText: duplicateCurrent.name }).first();
  const duplicateName = (await duplicateCard.locator(".card-open strong").textContent()) ?? "";
  page.once("dialog", async (dialog) => dialog.accept());
  await duplicateCard.getByRole("button", { name: "Eliminar" }).click();
  await page.waitForFunction((name) => ![...document.querySelectorAll(".scenario-card strong")].some((element) => element.textContent === name), duplicateName);
  note("eliminar escenario", "copia se eliminó desde la lista y desapareció tras DELETE real");

  const persistedMain = await page.request.get(absoluteUrl(`/api/scenarios/${primaryScenarioId}`));
  assert.equal(persistedMain.status(), 200);
  const persistedMainJson = await persistedMain.json();
  assert.equal(persistedMainJson.name, "Fase 2 E2E renombrado");
  assert.equal(persistedMainJson.active, true);
  assert.equal(persistedMainJson.currentVersion, 4);
  assert.equal(persistedMainJson.revision, 6);
  assert.equal(persistedMainJson.blueprint.modules.length, 3);
  assert.equal(persistedMainJson.blueprint.connections.length, 2);
  assert.deepEqual(persistedMainJson.blueprint.modules.find((module) => module.number === 2).position, persistedPosition);
  note("SQLite final", "escenario principal sigue persistido con nombre, active, v4/r6, 3 nodos, 2 edges y posición tras todo el recorrido");

  console.log("PHASE2_E2E_OK", JSON.stringify({ checks: evidence.length, primaryScenarioId, evidence }));
} finally {
  await browser.close();
  await Promise.all(tempFiles.map((path) => unlink(path).catch(() => undefined)));
}
