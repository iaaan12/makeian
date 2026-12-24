import type { JsonValue } from "../domain/json";
import type { ResolvedConnection } from "./types";

export class HttpConnectorError extends Error {
  constructor(message: string, public readonly statusCode?: number) {
    super(message);
    this.name = "HttpConnectorError";
  }
}

export interface HttpRequestSpec {
  method: string;
  url: string;
  query?: Record<string, JsonValue>;
  headers?: Record<string, string>;
  body?: JsonValue | string;
  bodyMode?: "json" | "text";
  responseType?: "auto" | "json" | "text";
  timeoutMs?: number;
}

function applyAuth(url: URL, headers: Headers, connection?: ResolvedConnection) {
  if (!connection) return;
  const credentials = connection.credentials;
  if (connection.authType === "apiKey") {
    const name = String(credentials.name ?? "");
    const value = String(credentials.value ?? "");
    if (credentials.location === "query") url.searchParams.set(name, value);
    else headers.set(name, value);
  } else if (connection.authType === "bearer") {
    headers.set("authorization", `Bearer ${String(credentials.token ?? "")}`);
  } else if (connection.authType === "basic") {
    const raw = `${String(credentials.username ?? "")}:${String(credentials.password ?? "")}`;
    headers.set("authorization", `Basic ${Buffer.from(raw, "utf8").toString("base64")}`);
  } else if (connection.authType === "customHeaders") {
    const custom = credentials.headers;
    if (custom && typeof custom === "object" && !Array.isArray(custom)) {
      for (const [name, value] of Object.entries(custom)) headers.set(name, String(value));
    }
  } else if (connection.authType === "oauth2") {
    const tokenType = String(credentials.tokenType ?? "Bearer");
    headers.set("authorization", `${tokenType} ${String(credentials.accessToken ?? "")}`);
  }
}

export async function performHttpRequest(spec: HttpRequestSpec, connection: ResolvedConnection | undefined, signal: AbortSignal): Promise<JsonValue> {
  let url: URL;
  try {
    url = new URL(spec.url);
  } catch {
    throw new HttpConnectorError(`Invalid URL ${spec.url}`);
  }
  for (const [key, value] of Object.entries(spec.query ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, String(item));
    else url.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  const headers = new Headers(spec.headers ?? {});
  applyAuth(url, headers, connection);

  let body: string | undefined;
  if (spec.body !== undefined && !["GET", "HEAD"].includes(spec.method.toUpperCase())) {
    if (spec.bodyMode === "text" || typeof spec.body === "string") body = String(spec.body);
    else {
      body = JSON.stringify(spec.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
  }

  const timeoutMs = Math.max(1, spec.timeoutMs ?? 30_000);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = AbortSignal.any([signal, timeoutSignal]);
  let response: Response;
  try {
    response = await fetch(url, { method: spec.method, headers, body, signal: combinedSignal });
  } catch (error) {
    if (timeoutSignal.aborted) throw new HttpConnectorError(`HTTP request timed out after ${timeoutMs}ms`);
    throw new HttpConnectorError(error instanceof Error ? `HTTP request failed: ${error.message}` : "HTTP request failed");
  }

  const text = await response.text();
  if (!response.ok) {
    const snippet = text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
    throw new HttpConnectorError(`HTTP ${response.status} ${response.statusText}${snippet ? `: ${snippet}` : ""}`, response.status);
  }

  const responseType = spec.responseType ?? "auto";
  let parsed: JsonValue;
  if (responseType === "text") parsed = text;
  else if (responseType === "json") {
    try {
      parsed = text ? JSON.parse(text) as JsonValue : null;
    } catch {
      throw new HttpConnectorError("Response was not valid JSON");
    }
  } else {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("json")) {
      try { parsed = text ? JSON.parse(text) as JsonValue : null; }
      catch { parsed = text; }
    } else parsed = text;
  }

  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: parsed,
  };
}
