import { useEffect, useMemo, useState } from "react";
import type { AppManifest, AuthType, ModuleFieldManifest } from "../../../src/apps/types";
import { authDefinitions } from "../../../src/apps/types";
import type { JsonValue } from "../../../src/domain/json";
import type { ConnectionSummary } from "../../../src/connections/repository";
import { api } from "../api";

function valueForField(field: ModuleFieldManifest, raw: string | boolean): JsonValue {
  if (field.type === "boolean") return Boolean(raw);
  if (field.type === "number") {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error(`${field.label} debe ser un número`);
    return value;
  }
  if (field.type === "object" || field.type === "array" || field.type === "any") {
    if (typeof raw !== "string") return raw;
    try { return JSON.parse(raw) as JsonValue; }
    catch { if (field.type === "any") return raw; throw new Error(`${field.label} debe ser JSON válido`); }
  }
  return String(raw);
}

function authFields(type: AuthType): Array<{ name: string; label: string; secret?: boolean; type?: "text" | "textarea" | "select"; options?: string[] }> {
  if (type === "apiKey") return [
    { name: "name", label: "Nombre del header/query" },
    { name: "value", label: "API key", secret: true },
    { name: "location", label: "Ubicación", type: "select", options: ["header", "query"] },
  ];
  if (type === "bearer") return [{ name: "token", label: "Bearer token", secret: true }];
  if (type === "basic") return [{ name: "username", label: "Usuario" }, { name: "password", label: "Password", secret: true }];
  if (type === "customHeaders") return [{ name: "headers", label: "Headers JSON", secret: true, type: "textarea" }];
  if (type === "oauth2") return [
    { name: "clientId", label: "Client ID" },
    { name: "clientSecret", label: "Client secret", secret: true },
    { name: "accessToken", label: "Access token", secret: true },
    { name: "refreshToken", label: "Refresh token", secret: true },
    { name: "expiresAt", label: "Expires at" },
    { name: "tokenType", label: "Token type" },
  ];
  return [];
}

export function ConnectionsPanel({
  apps,
  connections,
  onRefresh,
  onError,
  initialAppId,
}: {
  apps: AppManifest[];
  connections: ConnectionSummary[];
  onRefresh: () => Promise<void>;
  onError: (message: string) => void;
  initialAppId?: string;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("Nueva conexión");
  const [appId, setAppId] = useState(initialAppId ?? apps[0]?.id ?? "");
  const currentApp = apps.find((app) => app.id === appId) ?? null;
  const availableAuth = currentApp ? authDefinitions(currentApp) : [];
  const [authType, setAuthType] = useState<AuthType>((availableAuth[0]?.type ?? "none") as AuthType);
  const [settings, setSettings] = useState<Record<string, string | boolean>>({});
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const editing = useMemo(() => connections.find((connection) => connection.id === editingId) ?? null, [connections, editingId]);

  useEffect(() => {
    if (!editing) return;
    setName(editing.name);
    setAppId(editing.appId);
    setAuthType(editing.authType);
    setSettings(Object.fromEntries(Object.entries(editing.settings).map(([key, value]) => [key, typeof value === "boolean" ? value : typeof value === "object" ? JSON.stringify(value) : String(value)])));
    setCredentials({});
  }, [editing]);

  useEffect(() => {
    if (editing) return;
    const app = apps.find((candidate) => candidate.id === appId);
    const nextAuth = authDefinitions(app ?? apps[0]).find((auth) => auth.type === authType)?.type ?? authDefinitions(app ?? apps[0])[0]?.type ?? "none";
    setAuthType(nextAuth);
  }, [appId, apps, editing]);

  function reset() {
    setEditingId(null);
    setName("Nueva conexión");
    if (initialAppId) setAppId(initialAppId);
    setSettings({});
    setCredentials({});
  }

  async function submit() {
    if (!currentApp || !name.trim()) return;
    try {
      setBusy(true);
      const parsedSettings: Record<string, JsonValue> = {};
      for (const field of currentApp.connectionFields ?? []) {
        const raw = settings[field.name];
        if (raw === undefined || raw === "") continue;
        parsedSettings[field.name] = valueForField(field, raw);
      }
      const parsedCredentials: Record<string, JsonValue> = {};
      for (const field of authFields(authType)) {
        const raw = credentials[field.name];
        if (!raw) continue;
        parsedCredentials[field.name] = field.name === "headers" ? JSON.parse(raw) as JsonValue : raw;
      }
      if (!editing && authType === "apiKey" && !parsedCredentials.location) parsedCredentials.location = "header";
      if (!editing && authType === "oauth2" && !parsedCredentials.tokenType) parsedCredentials.tokenType = "Bearer";
      if (editing) {
        await api.updateConnection(editing.id, {
          expectedRevision: editing.revision,
          name: name.trim(),
          settings: parsedSettings,
          ...(Object.keys(parsedCredentials).length ? { credentials: parsedCredentials } : {}),
        });
      } else {
        await api.createConnection({ name: name.trim(), appId, authType, settings: parsedSettings, credentials: parsedCredentials });
      }
      await onRefresh();
      reset();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }

  return (
    <section className="connections-panel" aria-label="Conexiones">
      <div className="connections-heading"><div><h2>Conexiones</h2><p>Credenciales reutilizables cifradas en el vault local.</p></div></div>
      <div className="connection-list">
        {connections.map((connection) => (
          <div className="connection-card" key={connection.id}>
            <div><strong>{connection.name}</strong><span>{apps.find((app) => app.id === connection.appId)?.name ?? connection.appId} · {connection.authType} · r{connection.revision}</span></div>
            <div>
              <button className="text-button" onClick={() => setEditingId(connection.id)}>Editar</button>
              <button className="text-button danger-text" onClick={() => {
                if (!window.confirm(`¿Eliminar la conexión "${connection.name}"?`)) return;
                void api.deleteConnection(connection.id, connection.revision).then(onRefresh).catch((error) => onError(error instanceof Error ? error.message : String(error)));
              }}>Eliminar</button>
            </div>
          </div>
        ))}
      </div>
      <div className="connection-form">
        <input aria-label="Nombre de conexión" value={name} onChange={(event) => setName(event.target.value)} />
        <select aria-label="App de conexión" value={appId} disabled={Boolean(editing)} onChange={(event) => setAppId(event.target.value)}>
          {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select>
        <select aria-label="Tipo de autenticación" value={authType} disabled={Boolean(editing)} onChange={(event) => { setAuthType(event.target.value as AuthType); setCredentials({}); }}>
          {availableAuth.map((auth) => <option key={auth.type} value={auth.type}>{auth.label ?? auth.type}</option>)}
        </select>
        {(currentApp?.connectionFields ?? []).map((field) => field.type === "boolean" ? (
          <label className="connection-checkbox" key={field.name}><input type="checkbox" checked={Boolean(settings[field.name])} onChange={(event) => setSettings((current) => ({ ...current, [field.name]: event.target.checked }))} />{field.label}</label>
        ) : (
          <label key={field.name}>{field.label}<input aria-label={field.label} type={field.secret ? "password" : "text"} autoComplete={field.secret ? "off" : undefined} value={String(settings[field.name] ?? field.default ?? "")} onChange={(event) => setSettings((current) => ({ ...current, [field.name]: event.target.value }))} placeholder={editing && field.secret ? "Dejar vacío para conservar" : field.description} /></label>
        ))}
        {authFields(authType).map((field) => (
          <label key={field.name}>{field.label}
            {field.type === "textarea" ? <textarea aria-label={field.label} value={credentials[field.name] ?? ""} onChange={(event) => setCredentials((current) => ({ ...current, [field.name]: event.target.value }))} /> : field.type === "select" ? (
              <select aria-label={field.label} value={credentials[field.name] ?? field.options?.[0] ?? ""} onChange={(event) => setCredentials((current) => ({ ...current, [field.name]: event.target.value }))}>{field.options?.map((option) => <option key={option}>{option}</option>)}</select>
            ) : <input aria-label={field.label} type={field.secret ? "password" : "text"} autoComplete="off" value={credentials[field.name] ?? ""} onChange={(event) => setCredentials((current) => ({ ...current, [field.name]: event.target.value }))} placeholder={editing ? "Dejar vacío para conservar" : undefined} />}
          </label>
        ))}
        {authType === "oauth2" && <p className="connection-note">Fase 3 guarda tokens OAuth2 de forma segura. El login/callback interactivo se agrega en una fase posterior.</p>}
        <div className="connection-form-actions"><button className="button primary" disabled={busy} onClick={() => void submit()}>{editing ? "Guardar conexión" : "Crear conexión"}</button>{editing && <button className="button secondary" onClick={reset}>Cancelar</button>}</div>
      </div>
    </section>
  );
}
