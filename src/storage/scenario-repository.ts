import { randomUUID } from "node:crypto";
import type { Blueprint } from "../domain/blueprint";
import { parseBlueprint } from "../domain/blueprint";
import type { LocalDatabase } from "./database";

interface ScenarioRow {
  id: string;
  name: string;
  active: number;
  current_version: number;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface VersionRow {
  version: number;
  blueprint_json: string;
  created_at: string;
}

export interface ScenarioRecord {
  id: string;
  name: string;
  active: boolean;
  currentVersion: number;
  revision: number;
  blueprint: Blueprint;
  createdAt: string;
  updatedAt: string;
}

export interface ScenarioSummary {
  id: string;
  name: string;
  active: boolean;
  currentVersion: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ScenarioVersionSummary {
  version: number;
  createdAt: string;
}

export class ScenarioNotFoundError extends Error {
  constructor(id: string) {
    super(`Scenario ${id} was not found`);
    this.name = "ScenarioNotFoundError";
  }
}

export class ScenarioRevisionConflictError extends Error {
  constructor(
    public readonly expectedRevision: number,
    public readonly currentRevision: number,
  ) {
    super(`Scenario revision changed: expected r${expectedRevision}, current is r${currentRevision}`);
    this.name = "ScenarioRevisionConflictError";
  }
}

export class ScenarioRepository {
  constructor(private readonly database: LocalDatabase) {}

  create(input: { name: string; blueprint: Blueprint; active?: boolean }): ScenarioRecord {
    const id = randomUUID();
    const versionId = randomUUID();
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database.db
        .prepare(
          `INSERT INTO scenarios (id, name, active, current_version, revision, created_at, updated_at)
           VALUES (?, ?, ?, 1, 1, ?, ?)`,
        )
        .run(id, input.name, input.active ? 1 : 0, now, now);
      this.database.db
        .prepare(
          `INSERT INTO scenario_versions (id, scenario_id, version, blueprint_json, created_at)
           VALUES (?, ?, 1, ?, ?)`,
        )
        .run(versionId, id, JSON.stringify(input.blueprint), now);
    });
    return this.get(id);
  }

  list(): ScenarioSummary[] {
    const rows = this.database.db
      .prepare(
        `SELECT id, name, active, current_version, revision, created_at, updated_at
         FROM scenarios ORDER BY updated_at DESC`,
      )
      .all() as unknown as ScenarioRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      active: Boolean(row.active),
      currentVersion: row.current_version,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  get(id: string): ScenarioRecord {
    const row = this.database.db
      .prepare(
        `SELECT id, name, active, current_version, revision, created_at, updated_at
         FROM scenarios WHERE id = ?`,
      )
      .get(id) as unknown as ScenarioRow | undefined;
    if (!row) throw new ScenarioNotFoundError(id);

    const version = this.database.db
      .prepare(
        `SELECT version, blueprint_json, created_at
         FROM scenario_versions WHERE scenario_id = ? AND version = ?`,
      )
      .get(id, row.current_version) as unknown as VersionRow;

    return {
      id: row.id,
      name: row.name,
      active: Boolean(row.active),
      currentVersion: row.current_version,
      revision: row.revision,
      blueprint: parseBlueprint(JSON.parse(version.blueprint_json)),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  update(
    id: string,
    input: { expectedRevision: number; name?: string; active?: boolean; blueprint?: Blueprint },
  ): ScenarioRecord {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const current = this.get(id);
      if (current.revision !== input.expectedRevision) {
        throw new ScenarioRevisionConflictError(input.expectedRevision, current.revision);
      }
      let nextVersion = current.currentVersion;
      if (input.blueprint) {
        nextVersion += 1;
        this.database.db
          .prepare(
            `INSERT INTO scenario_versions (id, scenario_id, version, blueprint_json, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(randomUUID(), id, nextVersion, JSON.stringify(input.blueprint), now);
      }
      const result = this.database.db
        .prepare(
          `UPDATE scenarios
           SET name = ?, active = ?, current_version = ?, revision = ?, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(
          input.name ?? current.name,
          input.active === undefined ? (current.active ? 1 : 0) : input.active ? 1 : 0,
          nextVersion,
          current.revision + 1,
          now,
          id,
          current.revision,
        );
      if (result.changes !== 1) {
        const latest = this.get(id);
        throw new ScenarioRevisionConflictError(input.expectedRevision, latest.revision);
      }
    });
    return this.get(id);
  }

  delete(id: string, expectedRevision: number): void {
    this.database.transaction(() => {
      const current = this.get(id);
      if (current.revision !== expectedRevision) {
        throw new ScenarioRevisionConflictError(expectedRevision, current.revision);
      }
      const result = this.database.db
        .prepare("DELETE FROM scenarios WHERE id = ? AND revision = ?")
        .run(id, current.revision);
      if (result.changes === 0) throw new ScenarioNotFoundError(id);
    });
  }

  listVersions(id: string): ScenarioVersionSummary[] {
    this.get(id);
    const rows = this.database.db
      .prepare(
        `SELECT version, created_at FROM scenario_versions
         WHERE scenario_id = ? ORDER BY version DESC`,
      )
      .all(id) as unknown as VersionRow[];
    return rows.map((row) => ({ version: row.version, createdAt: row.created_at }));
  }

  getVersion(id: string, version: number): Blueprint {
    this.get(id);
    const row = this.database.db
      .prepare(
        `SELECT version, blueprint_json, created_at FROM scenario_versions
         WHERE scenario_id = ? AND version = ?`,
      )
      .get(id, version) as unknown as VersionRow | undefined;
    if (!row) throw new ScenarioNotFoundError(`${id}@${version}`);
    return parseBlueprint(JSON.parse(row.blueprint_json));
  }
}
