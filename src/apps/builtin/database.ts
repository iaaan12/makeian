import { DatabaseSync } from "node:sqlite";
import { defineApp, defineModule } from "../sdk";
import type { JsonValue } from "../../domain/json";

function positional(parameters: Record<string, JsonValue>): JsonValue[] {
  return Array.isArray(parameters.params) ? parameters.params : [];
}

export const databaseApp = defineApp({
  manifest: {
    id: "database",
    name: "Database",
    version: "1.0.0",
    description: "Run SQL against SQLite, PostgreSQL or MySQL connections.",
    auth: [{ type: "none", label: "SQLite / no auth" }, { type: "basic", label: "Username + password" }],
    connectionFields: [
      { name: "driver", label: "Driver", type: "string", required: true, options: ["sqlite", "postgres", "mysql"].map((value) => ({ label: value, value })) },
      { name: "filename", label: "SQLite file", type: "string" },
      { name: "host", label: "Host", type: "string" },
      { name: "port", label: "Port", type: "number" },
      { name: "database", label: "Database", type: "string" },
      { name: "ssl", label: "SSL", type: "boolean" },
    ],
    modules: [{
      id: "query",
      name: "Run SQL",
      kind: "action",
      connection: "required",
      connectionAuth: ["none", "basic"],
      input: [
        { name: "sql", label: "SQL", type: "string", required: true, multiline: true },
        { name: "params", label: "Parameters", type: "array", default: [] },
        { name: "mode", label: "Mode", type: "string", default: "all", options: [{ label: "Rows", value: "all" }, { label: "Execute", value: "run" }] },
      ],
      output: [{ name: "rows", label: "Rows", type: "array" }, { name: "changes", label: "Changes", type: "number" }, { name: "lastInsertRowid", label: "Last insert rowid", type: "any" }],
    }],
  },
  modules: {
    query: defineModule({ id: "query", name: "Run SQL", kind: "action", connection: "required", connectionAuth: ["none", "basic"] }, async ({ parameters, connection }) => {
      if (!connection) throw new Error("Database module requires a connection");
      const driver = String(connection.settings.driver ?? "sqlite");
      const sql = String(parameters.sql ?? "");
      const params = positional(parameters);
      const mode = parameters.mode === "run" ? "run" : "all";
      if (driver === "sqlite") {
        const filename = String(connection.settings.filename ?? "");
        if (!filename) throw new Error("SQLite connection requires filename");
        const db = new DatabaseSync(filename);
        try {
          const statement = db.prepare(sql);
          if (mode === "run") {
            const result = statement.run(...params as Array<string | number | bigint | null | Uint8Array>);
            return { bundles: [{ changes: Number(result.changes), lastInsertRowid: typeof result.lastInsertRowid === "bigint" ? result.lastInsertRowid.toString() : result.lastInsertRowid }] };
          }
          const rows = statement.all(...params as Array<string | number | bigint | null | Uint8Array>) as unknown[];
          return { bundles: [{ rows: JSON.parse(JSON.stringify(rows)) as JsonValue }] };
        } finally {
          db.close();
        }
      }
      if (driver === "postgres") {
        const { Client } = await import("pg");
        const client = new Client({
          host: String(connection.settings.host ?? "localhost"),
          port: Number(connection.settings.port ?? 5432),
          database: String(connection.settings.database ?? ""),
          user: String(connection.credentials.username ?? ""),
          password: String(connection.credentials.password ?? ""),
          ssl: connection.settings.ssl === true ? { rejectUnauthorized: false } : undefined,
        });
        await client.connect();
        try {
          const result = await client.query(sql, params);
          return { bundles: [{ rows: result.rows as JsonValue, changes: result.rowCount ?? 0 }] };
        } finally { await client.end(); }
      }
      if (driver === "mysql") {
        const mysql = await import("mysql2/promise");
        const connectionHandle = await mysql.createConnection({
          host: String(connection.settings.host ?? "localhost"),
          port: Number(connection.settings.port ?? 3306),
          database: String(connection.settings.database ?? ""),
          user: String(connection.credentials.username ?? ""),
          password: String(connection.credentials.password ?? ""),
          ssl: connection.settings.ssl === true ? {} : undefined,
        });
        try {
          const [result] = await connectionHandle.execute(sql, params as any[]);
          const json = JSON.parse(JSON.stringify(result)) as JsonValue;
          const bundle: JsonValue = Array.isArray(json) ? { rows: json } : { result: json };
          return { bundles: [bundle] };
        } finally { await connectionHandle.end(); }
      }
      throw new Error(`Unsupported database driver ${driver}`);
    }),
  },
});
