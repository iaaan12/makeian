import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class LocalDatabase {
  readonly db: DatabaseSync;

  constructor(databasePath: string) {
    if (databasePath !== ":memory:") {
      mkdirSync(dirname(resolve(databasePath)), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scenarios (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        current_version INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scenario_versions (
        id TEXT PRIMARY KEY,
        scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        blueprint_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(scenario_id, version)
      );

      CREATE TABLE IF NOT EXISTS executions (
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

      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        app_id TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        settings_json TEXT NOT NULL DEFAULT '{}',
        encrypted_payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_scenario_versions_scenario_id
        ON scenario_versions(scenario_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_executions_scenario_id
        ON executions(scenario_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_connections_app_id
        ON connections(app_id, name);
    `);

    const scenarioColumns = this.db
      .prepare("PRAGMA table_info(scenarios)")
      .all() as unknown as Array<{ name: string }>;
    if (!scenarioColumns.some((column) => column.name === "revision")) {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db.exec("ALTER TABLE scenarios ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;");
        this.db.exec("UPDATE scenarios SET revision = CASE WHEN current_version > 0 THEN current_version ELSE 1 END;");
        this.db.exec("COMMIT;");
      } catch (error) {
        this.db.exec("ROLLBACK;");
        throw error;
      }
    }

    const connectionColumns = this.db
      .prepare("PRAGMA table_info(connections)")
      .all() as unknown as Array<{ name: string }>;
    if (!connectionColumns.some((column) => column.name === "revision")) {
      this.db.exec("ALTER TABLE connections ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;");
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
