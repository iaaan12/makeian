import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultAppRegistry } from "../src/apps/create-registry";
import { ScenarioService } from "../src/services/scenario-service";
import { LocalDatabase } from "../src/storage/database";
import { ExecutionRepository } from "../src/storage/execution-repository";
import { ScenarioRepository } from "../src/storage/scenario-repository";
import { basicBlueprint, triggerInput } from "./helpers";

const tempFolders: string[] = [];

afterEach(() => {
  for (const folder of tempFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function serviceFor(database: LocalDatabase) {
  return new ScenarioService(
    new ScenarioRepository(database),
    new ExecutionRepository(database),
    createDefaultAppRegistry(),
  );
}

describe("Phase 1 end-to-end persistence and execution", () => {
  it("creates, saves to SQLite, reloads after reopening the DB, and executes a scenario", async () => {
    const folder = mkdtempSync(join(tmpdir(), "makeian-phase1-"));
    tempFolders.push(folder);
    const dbPath = join(folder, "makeian.sqlite");

    const firstDatabase = new LocalDatabase(dbPath);
    const firstService = serviceFor(firstDatabase);
    const created = firstService.create({ name: "Persisted scenario", blueprint: basicBlueprint() });
    expect(created.currentVersion).toBe(1);
    expect(created.revision).toBe(1);
    firstDatabase.close();

    const reopenedDatabase = new LocalDatabase(dbPath);
    const reopenedService = serviceFor(reopenedDatabase);
    const loaded = reopenedService.get(created.id);
    expect(loaded.name).toBe("Persisted scenario");
    expect(loaded.blueprint.modules).toHaveLength(3);

    const run = await reopenedService.run(created.id, triggerInput);
    expect(run.status).toBe("success");
    expect(run.operations).toBe(3);
    expect(run.steps.map((step) => step.moduleNumber)).toEqual([1, 2, 3]);
    expect(run.outputBundles).toEqual([
      {
        greeting: "Hola Ian",
        sourceAmount: 42,
        firstTag: "local",
        summary: "Hola Ian | monto=42",
        previous: {
          greeting: "Hola Ian",
          sourceAmount: 42,
          firstTag: "local",
        },
      },
    ]);
    const persistedExecution = reopenedDatabase.db
      .prepare(
        `SELECT status, scenario_version, output_json, error_json, operations
         FROM executions WHERE id = ?`,
      )
      .get(run.executionId) as unknown as {
        status: string;
        scenario_version: number;
        output_json: string;
        error_json: string | null;
        operations: number;
      };
    expect(persistedExecution.status).toBe("success");
    expect(persistedExecution.scenario_version).toBe(1);
    expect(persistedExecution.error_json).toBeNull();
    expect(persistedExecution.operations).toBe(3);
    expect(JSON.parse(persistedExecution.output_json)).toEqual(run.outputBundles);
    reopenedDatabase.close();
  });

  it("creates a new immutable blueprint version when the scenario blueprint changes", () => {
    const database = new LocalDatabase(":memory:");
    const service = serviceFor(database);
    const created = service.create({ name: "Versioned", blueprint: basicBlueprint() });
    const edited = basicBlueprint();
    edited.name = "Version two";
    const updated = service.update(created.id, { blueprint: edited, expectedRevision: created.revision });

    expect(updated.currentVersion).toBe(2);
    expect(updated.revision).toBe(2);
    expect(service.listVersions(created.id).map((item) => item.version)).toEqual([2, 1]);
    expect(service.getVersion(created.id, 1).name).toBe("Phase 1 integration");
    expect(service.getVersion(created.id, 2).name).toBe("Version two");
    database.close();
  });

  it("migrates an existing SQLite database to scenario revisions idempotently", () => {
    const folder = mkdtempSync(join(tmpdir(), "makeian-phase1-migration-"));
    tempFolders.push(folder);
    const dbPath = join(folder, "legacy.sqlite");
    const legacy = new DatabaseSync(dbPath);
    const blueprint = basicBlueprint();
    const now = new Date().toISOString();
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE scenarios (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        current_version INTEGER NOT NULL,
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
    `);
    legacy.prepare(
      "INSERT INTO scenarios (id, name, active, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("legacy-scenario", "Legacy", 1, 3, now, now);
    for (let version = 1; version <= 3; version += 1) {
      const versionBlueprint = structuredClone(blueprint);
      versionBlueprint.name = `Legacy v${version}`;
      legacy.prepare(
        "INSERT INTO scenario_versions (id, scenario_id, version, blueprint_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(`legacy-version-${version}`, "legacy-scenario", version, JSON.stringify(versionBlueprint), now);
    }
    legacy.close();

    const migrated = new LocalDatabase(dbPath);
    const migratedService = serviceFor(migrated);
    const firstLoad = migratedService.get("legacy-scenario");
    expect(firstLoad.currentVersion).toBe(3);
    expect(firstLoad.revision).toBe(3);
    expect(firstLoad.name).toBe("Legacy");
    expect(firstLoad.active).toBe(true);
    expect(migratedService.listVersions("legacy-scenario").map((version) => version.version)).toEqual([3, 2, 1]);
    migrated.close();

    const reopened = new LocalDatabase(dbPath);
    const reopenedService = serviceFor(reopened);
    const secondLoad = reopenedService.get("legacy-scenario");
    expect(secondLoad.currentVersion).toBe(3);
    expect(secondLoad.revision).toBe(3);
    expect(reopenedService.listVersions("legacy-scenario").map((version) => version.version)).toEqual([3, 2, 1]);
    expect(reopened.db.prepare("PRAGMA table_info(scenarios)").all()
      .filter((column) => (column as { name: string }).name === "revision")).toHaveLength(1);
    reopened.close();
  });

  it("persists a failed execution when an engine limit is exceeded", async () => {
    const database = new LocalDatabase(":memory:");
    const service = serviceFor(database);
    const blueprint = basicBlueprint();
    blueprint.settings.maxOperations = 2;
    const created = service.create({ name: "Limited", blueprint });

    await expect(service.run(created.id, triggerInput)).rejects.toThrow("Operation count exceeds configured limit 2");

    const persistedFailure = database.db
      .prepare(
        `SELECT status, scenario_version, output_json, error_json
         FROM executions WHERE scenario_id = ? ORDER BY started_at DESC LIMIT 1`,
      )
      .get(created.id) as unknown as {
        status: string;
        scenario_version: number;
        output_json: string | null;
        error_json: string;
      };
    expect(persistedFailure.status).toBe("error");
    expect(persistedFailure.scenario_version).toBe(1);
    expect(persistedFailure.output_json).toBeNull();
    expect(JSON.parse(persistedFailure.error_json)).toMatchObject({
      name: "ExecutionLimitError",
      message: "Operation count exceeds configured limit 2",
    });
    database.close();
  });
});
