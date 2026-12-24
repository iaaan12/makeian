import { randomUUID } from "node:crypto";
import type { JsonValue } from "../domain/json";
import type { AuthType, ResolvedConnection } from "../apps/types";
import type { LocalDatabase } from "../storage/database";
import { decryptJson, encryptJson, type EncryptedPayload } from "./crypto";

interface ConnectionRow {
  id: string;
  name: string;
  app_id: string;
  auth_type: AuthType;
  revision: number;
  settings_json: string;
  encrypted_payload: string;
  created_at: string;
  updated_at: string;
}

interface VaultPayloadV1 {
  __makeianVault: 1;
  credentials: Record<string, JsonValue>;
  secretSettings: Record<string, JsonValue>;
}

export interface ConnectionSummary {
  id: string;
  name: string;
  appId: string;
  authType: AuthType;
  revision: number;
  settings: Record<string, JsonValue>;
  createdAt: string;
  updatedAt: string;
}

export class ConnectionNotFoundError extends Error {
  constructor(id: string) {
    super(`Connection ${id} was not found`);
    this.name = "ConnectionNotFoundError";
  }
}

function aad(row: Pick<ConnectionRow, "id" | "app_id" | "auth_type">): string {
  return `makeian:connection:v1:${row.id}:${row.app_id}:${row.auth_type}`;
}

function addSecretVariants(value: unknown, target: Set<string>): void {
  if (typeof value === "string" && value.length >= 3) {
    target.add(value);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) target.add(encoded);
    const formEncoded = new URLSearchParams({ value }).toString().slice("value=".length);
    if (formEncoded !== value) target.add(formEncoded);
    const jsonEscaped = JSON.stringify(value).slice(1, -1);
    if (jsonEscaped !== value) target.add(jsonEscaped);
    const base64 = Buffer.from(value, "utf8").toString("base64");
    if (base64) target.add(base64);
  }
  else if (Array.isArray(value)) for (const item of value) addSecretVariants(item, target);
  else if (value && typeof value === "object") for (const item of Object.values(value)) addSecretVariants(item, target);
}

function secretStrings(authType: AuthType, credentials: Record<string, JsonValue>, secretSettings: Record<string, JsonValue>): string[] {
  const target = new Set<string>();
  addSecretVariants(secretSettings, target);
  if (authType === "apiKey") addSecretVariants(credentials.value, target);
  else if (authType === "bearer") addSecretVariants(credentials.token, target);
  else if (authType === "basic") {
    addSecretVariants(credentials.username, target);
    addSecretVariants(credentials.password, target);
    const raw = `${String(credentials.username ?? "")}:${String(credentials.password ?? "")}`;
    if (raw !== ":") {
      target.add(raw);
      target.add(Buffer.from(raw, "utf8").toString("base64"));
      target.add(Buffer.from(`\0${String(credentials.username ?? "")}\0${String(credentials.password ?? "")}`, "utf8").toString("base64"));
    }
  } else if (authType === "customHeaders") addSecretVariants(credentials.headers, target);
  else if (authType === "oauth2") {
    addSecretVariants(credentials.clientSecret, target);
    addSecretVariants(credentials.accessToken, target);
    addSecretVariants(credentials.refreshToken, target);
  }
  return [...target];
}

export class ConnectionRepository {
  constructor(private readonly database: LocalDatabase, private readonly masterKey: Buffer) {}

  verifyMasterKey(): void {
    const rows = this.database.db.prepare(
      "SELECT id, name, app_id, auth_type, revision, settings_json, encrypted_payload, created_at, updated_at FROM connections ORDER BY id",
    ).all() as unknown as ConnectionRow[];
    for (const row of rows) this.decryptVault(row);
  }

  private decryptVault(row: ConnectionRow): { credentials: Record<string, JsonValue>; secretSettings: Record<string, JsonValue> } {
    const decrypted = decryptJson<Record<string, JsonValue> | VaultPayloadV1>(
      this.masterKey,
      aad(row),
      JSON.parse(row.encrypted_payload) as EncryptedPayload,
    );
    if (
      decrypted &&
      typeof decrypted === "object" &&
      !Array.isArray(decrypted) &&
      "__makeianVault" in decrypted &&
      decrypted.__makeianVault === 1 &&
      "credentials" in decrypted &&
      "secretSettings" in decrypted
    ) {
      const payload = decrypted as VaultPayloadV1;
      return { credentials: payload.credentials, secretSettings: payload.secretSettings };
    }
    return { credentials: decrypted as Record<string, JsonValue>, secretSettings: {} };
  }

  private encryptVault(
    row: Pick<ConnectionRow, "id" | "app_id" | "auth_type">,
    credentials: Record<string, JsonValue>,
    secretSettings: Record<string, JsonValue>,
  ): string {
    const payload: VaultPayloadV1 = { __makeianVault: 1, credentials, secretSettings };
    return JSON.stringify(encryptJson(this.masterKey, aad(row), payload));
  }

  private summary(row: ConnectionRow): ConnectionSummary {
    return {
      id: row.id,
      name: row.name,
      appId: row.app_id,
      authType: row.auth_type,
      revision: row.revision,
      settings: JSON.parse(row.settings_json) as Record<string, JsonValue>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  list(): ConnectionSummary[] {
    const rows = this.database.db.prepare(
      "SELECT id, name, app_id, auth_type, revision, settings_json, encrypted_payload, created_at, updated_at FROM connections ORDER BY name",
    ).all() as unknown as ConnectionRow[];
    return rows.map((row) => this.summary(row));
  }

  getSummary(id: string): ConnectionSummary {
    const row = this.getRow(id);
    return this.summary(row);
  }

  create(input: { name: string; appId: string; authType: AuthType; settings: Record<string, JsonValue>; secretSettings?: Record<string, JsonValue>; credentials: Record<string, JsonValue> }): ConnectionSummary {
    const id = randomUUID();
    const now = new Date().toISOString();
    const rowBase = { id, app_id: input.appId, auth_type: input.authType };
    const encrypted = this.encryptVault(rowBase, input.credentials, input.secretSettings ?? {});
    this.database.db.prepare(
      `INSERT INTO connections (id, name, app_id, auth_type, revision, settings_json, encrypted_payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    ).run(id, input.name, input.appId, input.authType, JSON.stringify(input.settings), encrypted, now, now);
    return this.getSummary(id);
  }

  update(id: string, input: { expectedRevision: number; name?: string; settings?: Record<string, JsonValue>; secretSettings?: Record<string, JsonValue>; credentials?: Record<string, JsonValue> }): ConnectionSummary {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const row = this.getRow(id);
      if (row.revision !== input.expectedRevision) throw new ConnectionRevisionConflictError(input.expectedRevision, row.revision);
      let encrypted = row.encrypted_payload;
      if (input.credentials !== undefined || input.secretSettings !== undefined) {
        const current = this.decryptVault(row);
        encrypted = this.encryptVault(
          row,
          input.credentials ?? current.credentials,
          input.secretSettings ?? current.secretSettings,
        );
      }
      const result = this.database.db.prepare(
        `UPDATE connections SET name = ?, settings_json = ?, encrypted_payload = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`,
      ).run(input.name ?? row.name, JSON.stringify(input.settings ?? JSON.parse(row.settings_json)), encrypted, now, id, input.expectedRevision);
      if (result.changes !== 1) throw new ConnectionRevisionConflictError(input.expectedRevision, this.getRow(id).revision);
    });
    return this.getSummary(id);
  }

  delete(id: string, expectedRevision: number): void {
    this.database.transaction(() => {
      const row = this.getRow(id);
      if (row.revision !== expectedRevision) throw new ConnectionRevisionConflictError(expectedRevision, row.revision);
      const result = this.database.db.prepare("DELETE FROM connections WHERE id = ? AND revision = ?").run(id, expectedRevision);
      if (result.changes !== 1) throw new ConnectionRevisionConflictError(expectedRevision, this.getRow(id).revision);
    });
  }

  resolve(id: string): ResolvedConnection {
    const row = this.getRow(id);
    const vault = this.decryptVault(row);
    const secrets = secretStrings(row.auth_type, vault.credentials, vault.secretSettings);
    return {
      ...this.summary(row),
      settings: { ...this.summary(row).settings, ...vault.secretSettings },
      credentials: vault.credentials,
      secretValues: [...new Set(secrets)],
    };
  }

  private getRow(id: string): ConnectionRow {
    const row = this.database.db.prepare(
      "SELECT id, name, app_id, auth_type, revision, settings_json, encrypted_payload, created_at, updated_at FROM connections WHERE id = ?",
    ).get(id) as unknown as ConnectionRow | undefined;
    if (!row) throw new ConnectionNotFoundError(id);
    return row;
  }
}

export class ConnectionRevisionConflictError extends Error {
  constructor(public readonly expectedRevision: number, public readonly currentRevision: number) {
    super(`Connection revision changed: expected r${expectedRevision}, current is r${currentRevision}`);
    this.name = "ConnectionRevisionConflictError";
  }
}
