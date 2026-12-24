import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface EncryptedPayload {
  version: 1;
  algorithm: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

export class VaultDecryptionError extends Error {
  constructor() {
    super("Connection secrets could not be decrypted with the configured master key");
    this.name = "VaultDecryptionError";
  }
}

export function encryptJson(key: Buffer, aad: string, value: unknown): EncryptedPayload {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {
    version: 1,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptJson<T>(key: Buffer, aad: string, payload: EncryptedPayload): T {
  try {
    if (payload.version !== 1 || payload.algorithm !== "aes-256-gcm") throw new Error("Unsupported payload");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plaintext) as T;
  } catch {
    throw new VaultDecryptionError();
  }
}

export function parseMasterKey(value: string): Buffer {
  const normalized = value.startsWith("base64:") ? value.slice(7) : value;
  const key = Buffer.from(normalized, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
    throw new Error("MAKEIAN_MASTER_KEY must be exactly 32 random bytes encoded as base64 (optionally prefixed with base64:)");
  }
  return key;
}
