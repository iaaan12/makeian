import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { LocalDatabase } from "../storage/database";
import { parseMasterKey } from "./crypto";

export class VaultKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultKeyError";
  }
}

export function resolveMasterKey(database: LocalDatabase, databasePath: string, explicitPath?: string): { key: Buffer; source: "env" | "file" | "ephemeral"; path?: string } {
  const fromEnv = process.env.MAKEIAN_MASTER_KEY;
  if (fromEnv) return { key: parseMasterKey(fromEnv), source: "env" };
  if (databasePath === ":memory:") return { key: randomBytes(32), source: "ephemeral" };

  const configuredPath = explicitPath ?? process.env.MAKEIAN_MASTER_KEY_FILE;
  const keyPath = resolve(configuredPath ?? resolve(process.cwd(), ".data", "master.key"));
  if (existsSync(keyPath)) {
    try {
      return { key: parseMasterKey(readFileSync(keyPath, "utf8").trim()), source: "file", path: keyPath };
    } catch (error) {
      throw new VaultKeyError(error instanceof Error ? `Invalid master key file: ${error.message}` : "Invalid master key file");
    }
  }

  const row = database.db.prepare("SELECT COUNT(*) AS count FROM connections").get() as unknown as { count: number };
  if (row.count > 0) {
    throw new VaultKeyError(`Master key file ${keyPath} is missing but encrypted connections already exist`);
  }
  const key = randomBytes(32);
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, `${key.toString("base64")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return { key, source: "file", path: keyPath };
}
