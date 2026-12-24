import { afterEach, describe, expect, it } from "vitest";
import { createRuntime } from "../src/runtime";
import { basicBlueprint } from "./helpers";
import type { Blueprint } from "../src/domain/blueprint";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function blueprintFor(app: string, module: string, parameters: Record<string, any>, connectionId?: string): Blueprint {
  const blueprint = basicBlueprint();
  blueprint.modules = [
    blueprint.modules[0],
    {
      id: "factory-action",
      number: 2,
      app,
      module,
      kind: app === "gmail" && module === "search_messages" || app === "google-sheets" && module === "get_values" ? "search" : "action",
      enabled: true,
      parameters,
      ...(connectionId ? { connectionId } : {}),
    },
  ];
  blueprint.connections = [{ id: "factory-edge", from: blueprint.modules[0].id, to: "factory-action" }];
  return blueprint;
}

describe("Phase 3 factory connector contracts", () => {
  it("executes every declarative factory family through the shared HTTP path without internet", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: input instanceof Request ? input.url : String(input),
        method: init?.method ?? (input instanceof Request ? input.method : "GET"),
        headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true, call: calls.length }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 13) });
    try {
      const gmail = runtime.connections.create({ name: "Gmail", appId: "gmail", authType: "bearer", credentials: { token: "gmail-local-token" } });
      const sheets = runtime.connections.create({ name: "Sheets", appId: "google-sheets", authType: "bearer", credentials: { token: "sheets-local-token" } });
      const shopify = runtime.connections.create({ name: "Shopify", appId: "shopify", authType: "customHeaders", credentials: { headers: { "X-Shopify-Access-Token": "shopify-local-token" } } });
      const whatsapp = runtime.connections.create({ name: "WhatsApp", appId: "whatsapp-business", authType: "bearer", credentials: { token: "wa-local-token" } });
      const boti = runtime.connections.create({ name: "BOTI", appId: "boti", authType: "apiKey", credentials: { name: "X-BOTI-Key", value: "boti-local-token", location: "header" } });
      const gemini = runtime.connections.create({ name: "Gemini", appId: "gemini", authType: "apiKey", credentials: { name: "key", value: "gemini-local-token", location: "query" } });

      const cases = [
        { app: "webhooks", module: "send", method: "POST", parameters: { url: "http://local.mock/hook", payload: { hello: "world" } }, expect: /http:\/\/local\.mock\/hook$/, expectedBody: { hello: "world" } },
        { app: "gmail", module: "search_messages", method: "GET", connectionId: gmail.id, parameters: { userId: "me", q: "from:test@example.com", maxResults: 3 }, expect: /gmail\/v1\/users\/me\/messages\?.*q=from%3Atest%40example\.com/ },
        { app: "gmail", module: "get_message", method: "GET", connectionId: gmail.id, parameters: { userId: "me", messageId: "abc123", format: "full" }, expect: /gmail\/v1\/users\/me\/messages\/abc123\?format=full/ },
        { app: "gmail", module: "send_raw", method: "POST", connectionId: gmail.id, parameters: { userId: "me", body: { raw: "RFC2822" } }, expect: /gmail\/v1\/users\/me\/messages\/send$/ },
        { app: "google-sheets", module: "get_values", method: "GET", connectionId: sheets.id, parameters: { spreadsheetId: "sheet123", range: "Sheet1!A1:B2" }, expect: /spreadsheets\/sheet123\/values\/Sheet1!A1%3AB2$/ },
        { app: "google-sheets", module: "append_values", method: "POST", connectionId: sheets.id, parameters: { spreadsheetId: "sheet123", range: "Sheet1!A:B", valueInputOption: "USER_ENTERED", body: { values: [[1, 2]] } }, expect: /Sheet1!A%3AB:append\?valueInputOption=USER_ENTERED/ },
        { app: "google-sheets", module: "update_values", method: "PUT", connectionId: sheets.id, parameters: { spreadsheetId: "sheet123", range: "Sheet1!A1:B1", valueInputOption: "RAW", body: { values: [[1, 2]] } }, expect: /Sheet1!A1%3AB1\?valueInputOption=RAW/ },
        { app: "shopify", module: "admin_request", method: "PUT", connectionId: shopify.id, parameters: { method: "PUT", shop: "demo.myshopify.com", apiVersion: "2026-07", path: "products/1.json", body: { product: { title: "Local" } } }, expect: /demo\.myshopify\.com\/admin\/api\/2026-07\/products\/1\.json$/ },
        { app: "shopify", module: "storefront_graphql", method: "POST", connectionId: shopify.id, parameters: { shop: "demo.myshopify.com", apiVersion: "2026-07", body: { query: "{ shop { name } }" } }, expect: /demo\.myshopify\.com\/api\/2026-07\/graphql\.json$/, expectedBody: { query: "{ shop { name } }" } },
        { app: "whatsapp-business", module: "send_message", method: "POST", connectionId: whatsapp.id, parameters: { graphVersion: "v23.0", phoneNumberId: "12345", body: { messaging_product: "whatsapp", to: "15550000000", type: "text" } }, expect: /graph\.facebook\.com\/v23\.0\/12345\/messages$/ },
        { app: "boti", module: "request", method: "POST", connectionId: boti.id, parameters: { baseUrl: "http://local.mock", path: "messages/send", body: { text: "hola" } }, expect: /http:\/\/local\.mock\/messages\/send$/ },
        { app: "gemini", module: "generate_content", method: "POST", connectionId: gemini.id, parameters: { model: "gemini-test", body: { contents: [] } }, expect: /models\/gemini-test:generateContent\?key=gemini-local-token/, expectedBody: { contents: [] } },
        { app: "gemini", module: "embed_content", method: "POST", connectionId: gemini.id, parameters: { model: "embed-test", body: { content: {} } }, expect: /models\/embed-test:embedContent\?key=gemini-local-token/, expectedBody: { content: {} } },
      ];

      for (const item of cases) {
        const scenario = runtime.service.create({
          name: `${item.app}.${item.module}`,
          blueprint: blueprintFor(item.app, item.module, item.parameters, item.connectionId),
        });
        const result = await runtime.service.run(scenario.id, {});
        expect(result.status).toBe("success");
        const call = calls.at(-1);
        expect(call?.url).toMatch(item.expect);
        expect(call?.method).toBe(item.method);
        if ("expectedBody" in item) expect(JSON.parse(call?.body ?? "null")).toEqual(item.expectedBody);
      }

      expect(calls[1].headers.get("authorization")).toBe("Bearer gmail-local-token");
      expect(calls[4].headers.get("authorization")).toBe("Bearer sheets-local-token");
      expect(calls[7].headers.get("x-shopify-access-token")).toBe("shopify-local-token");
      expect(calls[9].headers.get("authorization")).toBe("Bearer wa-local-token");
      expect(calls[10].headers.get("x-boti-key")).toBe("boti-local-token");
      expect(JSON.parse(calls[3].body ?? "{}")).toEqual({ raw: "RFC2822" });
      expect(JSON.parse(calls[5].body ?? "{}")).toEqual({ values: [[1, 2]] });
    } finally {
      runtime.database.close();
    }
  });

  it("keeps database adapters decoupled and runtime drivers installed", () => {
    const runtime = createRuntime({ databasePath: ":memory:", masterKey: Buffer.alloc(32, 14) });
    try {
      const manifest = runtime.registry.manifest("database");
      const driver = manifest.connectionFields?.find((field) => field.name === "driver");
      expect(driver?.options?.map((option) => option.value)).toEqual(["sqlite", "postgres", "mysql"]);
      expect(require.resolve("pg")).toBeTruthy();
      expect(require.resolve("mysql2/promise")).toBeTruthy();
    } finally {
      runtime.database.close();
    }
  });
});
