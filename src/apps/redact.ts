import type { JsonValue } from "../domain/json";

export function redactString(value: string, secrets: string[]): string {
  let output = value;
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join("[REDACTED]");
  }
  return output;
}

export function redactJson(value: JsonValue, secrets: string[]): JsonValue {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|client[-_]?secret|access[-_]?token|refresh[-_]?token)/i.test(key)
        ? "[REDACTED]"
        : redactJson(item, secrets),
    ]));
  }
  return value;
}

export function redactError(error: unknown, secrets: string[]): Error {
  const original = error instanceof Error ? error : new Error(String(error));
  const sanitized = new Error(redactString(original.message, secrets));
  sanitized.name = original.name;
  return sanitized;
}
