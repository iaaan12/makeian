// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { AppManifest } from "../../../src/apps/types";
import { ConnectionsPanel } from "./ConnectionsPanel";

const apps: AppManifest[] = [
  {
    id: "alpha",
    name: "Alpha Connector",
    version: "1.0.0",
    auth: [
      {
        type: "oauth2",
        label: "OAuth Alpha",
        authorizationUrl: "https://auth.alpha.example/authorize",
        tokenUrl: "https://auth.alpha.example/token",
        scopes: ["alpha.read"],
      },
      { type: "basic", label: "Basic Alpha" },
    ],
    connectionFields: [
      { name: "region", label: "Región Alpha", type: "string" },
      { name: "sandbox", label: "Sandbox Alpha", type: "boolean" },
    ],
    modules: [],
  },
  {
    id: "beta",
    name: "Beta Connector",
    version: "1.0.0",
    auth: { type: "bearer", label: "Token Beta" },
    connectionFields: [
      { name: "tenant", label: "Tenant Beta", type: "string" },
    ],
    modules: [],
  },
];

describe("ConnectionsPanel metadata rendering", () => {
  it("derives app fields, auth choices and the OAuth boundary note from the selected manifest", async () => {
    const user = userEvent.setup();
    render(
      <ConnectionsPanel
        apps={apps}
        connections={[]}
        onRefresh={async () => undefined}
        onError={() => undefined}
      />,
    );

    const appSelect = screen.getByLabelText("App de conexión") as HTMLSelectElement;
    const authSelect = screen.getByLabelText("Tipo de autenticación") as HTMLSelectElement;

    expect(appSelect.value).toBe("alpha");
    expect([...authSelect.options].map((option) => [option.value, option.textContent])).toEqual([
      ["oauth2", "OAuth Alpha"],
      ["basic", "Basic Alpha"],
    ]);
    expect(authSelect.value).toBe("oauth2");
    expect(screen.getByLabelText("Región Alpha")).toBeTruthy();
    expect(screen.getByLabelText("Sandbox Alpha")).toBeTruthy();
    expect(screen.queryByLabelText("Tenant Beta")).toBeNull();
    expect(screen.getByText(/login\/callback interactivo se agrega en una fase posterior/i)).toBeTruthy();
    expect(screen.getByLabelText("Client ID")).toBeTruthy();
    expect(screen.getByLabelText("Access token")).toBeTruthy();

    await user.selectOptions(appSelect, "beta");

    expect([...authSelect.options].map((option) => [option.value, option.textContent])).toEqual([
      ["bearer", "Token Beta"],
    ]);
    expect(authSelect.value).toBe("bearer");
    expect(screen.queryByLabelText("Región Alpha")).toBeNull();
    expect(screen.queryByLabelText("Sandbox Alpha")).toBeNull();
    expect(screen.getByLabelText("Tenant Beta")).toBeTruthy();
    expect(screen.queryByText(/login\/callback interactivo/i)).toBeNull();
    expect(screen.getByLabelText("Bearer token")).toBeTruthy();
    expect(screen.queryByLabelText("Client ID")).toBeNull();
  });
});
