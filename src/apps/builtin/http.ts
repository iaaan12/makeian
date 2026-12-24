import { defineApp, defineModule } from "../sdk";
import { performHttpRequest } from "../http-client";
import type { JsonValue } from "../../domain/json";

function objectStrings(value: JsonValue | undefined): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === "string" ? item : JSON.stringify(item)]));
}

function objectValues(value: JsonValue | undefined): Record<string, JsonValue> {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export const httpApp = defineApp({
  manifest: {
    id: "http",
    name: "HTTP / REST",
    version: "1.0.0",
    description: "Generic HTTP client for any REST-style API.",
    auth: [
      { type: "none", label: "No auth" },
      { type: "apiKey", label: "API key" },
      { type: "bearer", label: "Bearer token" },
      { type: "basic", label: "Basic Auth" },
      { type: "customHeaders", label: "Custom headers" },
      { type: "oauth2", label: "OAuth2 token set" },
    ],
    modules: [{
      id: "request",
      name: "Make a request",
      kind: "action",
      description: "Calls an HTTP endpoint and emits status, headers and parsed body.",
      connection: "optional",
      input: [
        { name: "method", label: "Method", type: "string", default: "GET", options: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((value) => ({ label: value, value })) },
        { name: "url", label: "URL", type: "string", required: true, credentialSurface: "url" },
        { name: "query", label: "Query params", type: "object", default: {}, credentialSurface: "query" },
        { name: "headers", label: "Headers", type: "object", default: {}, credentialSurface: "headers" },
        { name: "body", label: "Body", type: "any", credentialSurface: "body" },
        { name: "bodyMode", label: "Body mode", type: "string", default: "json", options: [{ label: "JSON", value: "json" }, { label: "Text", value: "text" }] },
        { name: "responseType", label: "Response", type: "string", default: "auto", options: [{ label: "Auto", value: "auto" }, { label: "JSON", value: "json" }, { label: "Text", value: "text" }] },
        { name: "timeoutMs", label: "Timeout (ms)", type: "number", default: 30000 },
      ],
      output: [
        { name: "status", label: "Status", type: "number" },
        { name: "headers", label: "Headers", type: "object" },
        { name: "body", label: "Body", type: "any" },
      ],
    }],
  },
  modules: {
    request: defineModule({ id: "request", name: "Make a request", kind: "action", connection: "optional" }, async ({ parameters, connection, signal }) => {
      const result = await performHttpRequest({
        method: String(parameters.method ?? "GET"),
        url: String(parameters.url ?? ""),
        query: objectValues(parameters.query),
        headers: objectStrings(parameters.headers),
        body: parameters.body,
        bodyMode: parameters.bodyMode === "text" ? "text" : "json",
        responseType: parameters.responseType === "json" || parameters.responseType === "text" ? parameters.responseType : "auto",
        timeoutMs: typeof parameters.timeoutMs === "number" ? parameters.timeoutMs : 30_000,
      }, connection, signal);
      return { bundles: [result] };
    }),
  },
});
