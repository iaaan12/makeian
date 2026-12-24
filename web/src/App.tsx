import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  type ReactFlowInstance,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from "@xyflow/react";
import { authDefinitions, type AppManifest } from "../../src/apps/types";
import type { Blueprint, BlueprintModule } from "../../src/domain/blueprint";
import type { JsonValue } from "../../src/domain/json";
import type { ConnectionSummary } from "../../src/connections/repository";
import type { ScenarioRecord, ScenarioSummary, ScenarioVersionSummary } from "../../src/storage/scenario-repository";
import { api, ApiError, type BlueprintValidation, type RunResult } from "./api";
import {
  addModuleToBlueprint,
  buildStarterBlueprint,
  connectBlueprint,
  moduleDisplayName,
  paletteModules,
  removeModules,
  validationMessages,
} from "./editor-model";
import { ScenarioNode, type ScenarioFlowNode } from "./components/ScenarioNode";
import { ConnectionsPanel } from "./components/ConnectionsPanel";

const nodeTypes = { scenario: ScenarioNode };
const HISTORY_INDEX_KEY = "__makeianHistoryIndex";

type MakeianHistoryState = Record<string, unknown> & {
  [HISTORY_INDEX_KEY]?: number;
};

function readScenarioId(): string | null {
  return new URLSearchParams(window.location.search).get("scenario");
}

function historyStateObject(state: unknown): Record<string, unknown> {
  return state !== null && typeof state === "object" ? state as Record<string, unknown> : {};
}

function readHistoryIndex(state: unknown = window.history.state): number | null {
  const value = historyStateObject(state)[HISTORY_INDEX_KEY];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function ensureHistoryIndex(): number {
  const existing = readHistoryIndex();
  if (existing !== null) return existing;
  const initial = 0;
  window.history.replaceState(
    { ...historyStateObject(window.history.state), [HISTORY_INDEX_KEY]: initial } satisfies MakeianHistoryState,
    "",
    window.location.href,
  );
  return initial;
}

function setScenarioUrl(id: string | null, historyIndex: number, replace = false) {
  const url = id ? `/?scenario=${encodeURIComponent(id)}` : "/";
  const nextState = {
    ...historyStateObject(window.history.state),
    [HISTORY_INDEX_KEY]: historyIndex,
  } satisfies MakeianHistoryState;
  window.history[replace ? "replaceState" : "pushState"](nextState, "", url);
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return `${error.status ? `API ${error.status}: ` : ""}${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function App() {
  const [scenarioId, setScenarioId] = useState<string | null>(() => readScenarioId());
  const [apps, setApps] = useState<AppManifest[]>([]);
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [scenarios, setScenarios] = useState<ScenarioSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const dirtyGuard = useRef<(() => boolean) | null>(null);
  const historyIndex = useRef<number | null>(null);
  const restoringHistory = useRef(false);
  if (historyIndex.current === null) historyIndex.current = ensureHistoryIndex();

  const refreshScenarios = useCallback(async () => {
    setScenarios(await api.listScenarios());
  }, []);
  const refreshConnections = useCallback(async () => {
    setConnections(await api.listConnections());
  }, []);
  const setDirtyGuard = useCallback((guard: (() => boolean) | null) => {
    dirtyGuard.current = guard;
  }, []);

  useEffect(() => {
    void Promise.all([api.listApps(), api.listScenarios(), api.listConnections()])
      .then(([installedApps, scenarioList, connectionList]) => {
        setApps(installedApps);
        setScenarios(scenarioList);
        setConnections(connectionList);
      })
      .catch((error) => setGlobalError(errorMessage(error)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const targetIndex = readHistoryIndex(event.state);
      if (restoringHistory.current) {
        restoringHistory.current = false;
        if (targetIndex !== null) historyIndex.current = targetIndex;
        setScenarioId(readScenarioId());
        return;
      }

      const currentIndex = historyIndex.current ?? 0;
      if (dirtyGuard.current && !dirtyGuard.current()) {
        if (targetIndex !== null && targetIndex !== currentIndex) {
          restoringHistory.current = true;
          window.history.go(currentIndex - targetIndex);
        } else {
          setScenarioUrl(scenarioId, currentIndex, true);
        }
        return;
      }

      if (targetIndex !== null) historyIndex.current = targetIndex;
      setScenarioId(readScenarioId());
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [scenarioId]);

  const navigate = useCallback((id: string | null) => {
    if (dirtyGuard.current && !dirtyGuard.current()) return;
    const nextIndex = (historyIndex.current ?? 0) + 1;
    setScenarioUrl(id, nextIndex);
    historyIndex.current = nextIndex;
    setScenarioId(id);
  }, []);

  if (loading) return <div className="app-shell loading-state">Cargando Makeian…</div>;

  return (
    <div className="app-shell">
      {globalError && (
        <div className="global-error" role="alert">
          <span>{globalError}</span>
          <button onClick={() => setGlobalError(null)}>Cerrar</button>
        </div>
      )}
      {scenarioId ? (
        <ScenarioEditor
          scenarioId={scenarioId}
          apps={apps}
          connections={connections}
          onDirtyGuard={setDirtyGuard}
          onBack={() => navigate(null)}
          onChanged={refreshScenarios}
          onConnectionsChanged={refreshConnections}
          onError={setGlobalError}
        />
      ) : (
        <ScenarioList
          apps={apps}
          scenarios={scenarios}
          connections={connections}
          onRefresh={refreshScenarios}
          onRefreshConnections={refreshConnections}
          onOpen={(id) => navigate(id)}
          onError={setGlobalError}
        />
      )}
    </div>
  );
}

function ScenarioList({
  apps,
  scenarios,
  connections,
  onRefresh,
  onRefreshConnections,
  onOpen,
  onError,
}: {
  apps: AppManifest[];
  scenarios: ScenarioSummary[];
  connections: ConnectionSummary[];
  onRefresh: () => Promise<void>;
  onRefreshConnections: () => Promise<void>;
  onOpen: (id: string) => void;
  onError: (message: string | null) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("Nuevo escenario");
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function createScenario() {
    try {
      setCreating(true);
      const blueprint = buildStarterBlueprint(apps, newName.trim() || "Nuevo escenario");
      const created = await api.createScenario(newName.trim() || "Nuevo escenario", blueprint);
      await onRefresh();
      onOpen(created.id);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  }

  async function duplicateScenario(scenario: ScenarioSummary) {
    try {
      const copy = await api.duplicateScenario(scenario.id, `${scenario.name} copia`);
      await onRefresh();
      onOpen(copy.id);
    } catch (error) {
      onError(errorMessage(error));
    }
  }

  async function toggleScenario(scenario: ScenarioSummary) {
    try {
      await api.updateScenario(scenario.id, { active: !scenario.active, expectedRevision: scenario.revision });
      await onRefresh();
    } catch (error) {
      onError(errorMessage(error));
    }
  }

  async function deleteScenario(scenario: ScenarioSummary) {
    if (!window.confirm(`¿Eliminar "${scenario.name}"? Esta acción borra también sus versiones y ejecuciones.`)) return;
    try {
      await api.deleteScenario(scenario.id, scenario.revision);
      await onRefresh();
    } catch (error) {
      onError(errorMessage(error));
    }
  }

  async function importFile(file: File) {
    setImportError(null);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error("El archivo no contiene JSON válido");
      }
      const blueprint = parsed as Blueprint;
      const imported = await api.importScenario(blueprint, blueprint?.name ? `${blueprint.name} importado` : undefined);
      await onRefresh();
      onOpen(imported.id);
    } catch (error) {
      setImportError(errorMessage(error));
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  return (
    <main className="scenario-list-page">
      <header className="list-header">
        <div>
          <div className="brand-mark">M</div>
          <div>
            <h1>Makeian</h1>
            <p>Automatizaciones locales</p>
          </div>
        </div>
        <div className="header-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void importFile(file);
            }}
          />
          <button className="button secondary" onClick={() => fileInputRef.current?.click()}>Importar blueprint</button>
        </div>
      </header>

      <ConnectionsPanel
        apps={apps}
        connections={connections}
        onRefresh={onRefreshConnections}
        onError={(message) => onError(message)}
      />

      <section className="create-card">
        <div>
          <h2>Crear escenario</h2>
          <p>Se crea con el primer trigger disponible del registro de apps.</p>
        </div>
        <div className="create-row">
          <input aria-label="Nombre del nuevo escenario" value={newName} onChange={(event) => setNewName(event.target.value)} />
          <button className="button primary" disabled={creating || apps.length === 0} onClick={() => void createScenario()}>
            {creating ? "Creando…" : "Crear"}
          </button>
        </div>
        {importError && <div className="inline-error" role="alert">{importError}</div>}
      </section>

      <section className="scenario-grid" aria-label="Escenarios">
        {scenarios.length === 0 && <div className="empty-state">Todavía no hay escenarios.</div>}
        {scenarios.map((scenario) => (
          <article className="scenario-card" key={scenario.id}>
            <button className="card-open" onClick={() => onOpen(scenario.id)}>
              <div className="scenario-card-icon">⚙</div>
              <div>
                <strong>{scenario.name}</strong>
                <span>Versión {scenario.currentVersion} · rev {scenario.revision}</span>
              </div>
            </button>
            <div className="scenario-card-footer">
              <label className="switch-label">
                <input type="checkbox" checked={scenario.active} onChange={() => void toggleScenario(scenario)} />
                {scenario.active ? "Activo" : "Inactivo"}
              </label>
              <div className="scenario-card-actions">
                <button className="text-button" onClick={() => void duplicateScenario(scenario)}>Duplicar</button>
                <button className="text-button danger-text" onClick={() => void deleteScenario(scenario)}>Eliminar</button>
              </div>
            </div>
          </article>
        ))}
      </section>
    </main>
  );
}

function ScenarioEditor({
  scenarioId,
  apps,
  connections,
  onDirtyGuard,
  onBack,
  onChanged,
  onConnectionsChanged,
  onError,
}: {
  scenarioId: string;
  apps: AppManifest[];
  connections: ConnectionSummary[];
  onDirtyGuard: (guard: (() => boolean) | null) => void;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onConnectionsChanged: () => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const [scenario, setScenario] = useState<ScenarioRecord | null>(null);
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null);
  const [savedSignature, setSavedSignature] = useState("");
  const [selectedModuleId, setSelectedModuleId] = useState<string | null>(null);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [validation, setValidation] = useState<BlueprintValidation | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [validatedSignature, setValidatedSignature] = useState("");
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [metadataSaving, setMetadataSaving] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [parameterDraft, setParameterDraft] = useState("{}");
  const [parameterError, setParameterError] = useState<string | null>(null);
  const [runInput, setRunInput] = useState('{\n  "name": "Ian",\n  "amount": 42\n}');
  const [runInputError, setRunInputError] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<RunResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [versions, setVersions] = useState<ScenarioVersionSummary[]>([]);
  const [showConnections, setShowConnections] = useState(false);
  const [flowInstance, setFlowInstance] = useState<ReactFlowInstance<ScenarioFlowNode, Edge> | null>(null);
  const validationSequence = useRef(0);

  const blueprintSignature = blueprint === null ? "" : JSON.stringify(blueprint);
  const blueprintDirty = blueprint !== null && blueprintSignature !== savedSignature;
  const nameDirty = scenario !== null && nameDraft !== scenario.name;
  const hasUnsavedDraft = blueprintDirty || nameDirty || parameterError !== null;
  const selectedModule = blueprint?.modules.find((module) => module.id === selectedModuleId) ?? null;
  const selectedConnection = blueprint?.connections.find((connection) => connection.id === selectedConnectionId) ?? null;
  const selectedAppManifest = selectedModule ? apps.find((app) => app.id === selectedModule.app) ?? null : null;
  const selectedModuleManifest = selectedModule && selectedAppManifest
    ? selectedAppManifest.modules.find((module) => module.id === selectedModule.module) ?? null
    : null;
  const compatibleConnections = selectedModule && selectedModuleManifest
    ? connections.filter((connection) => connection.appId === selectedModule.app && (!selectedModuleManifest.connectionAuth?.length || selectedModuleManifest.connectionAuth.includes(connection.authType)))
    : [];

  useEffect(() => {
    let cancelled = false;
    validationSequence.current += 1;
    setScenario(null);
    setBlueprint(null);
    setValidation(null);
    setValidationError(null);
    setValidatedSignature("");
    setValidating(false);
    setSelectedConnectionId(null);
    setRunResult(null);
    setRunError(null);
    void Promise.all([api.getScenario(scenarioId), api.listVersions(scenarioId)])
      .then(([loaded, loadedVersions]) => {
        if (cancelled) return;
        setScenario(loaded);
        setBlueprint(loaded.blueprint);
        setSavedSignature(JSON.stringify(loaded.blueprint));
        setNameDraft(loaded.name);
        setVersions(loadedVersions);
        setSelectedModuleId(loaded.blueprint.modules[0]?.id ?? null);
      })
      .catch((error) => onError(errorMessage(error)));
    return () => { cancelled = true; };
  }, [scenarioId, onError]);

  useEffect(() => {
    if (!selectedModule) {
      setParameterDraft("{}");
      setParameterError(null);
      return;
    }
    setParameterDraft(JSON.stringify(selectedModule.parameters, null, 2));
    setParameterError(null);
  }, [selectedModuleId]);

  useEffect(() => {
    if (!blueprint) {
      validationSequence.current += 1;
      setValidation(null);
      setValidationError(null);
      setValidatedSignature("");
      setValidating(false);
      return;
    }
    const sequence = ++validationSequence.current;
    setValidating(true);
    const timer = window.setTimeout(() => {
      void api.validateBlueprint(blueprint)
        .then((result) => {
          if (validationSequence.current !== sequence) return;
          setValidation(result);
          setValidatedSignature(JSON.stringify(blueprint));
          setValidationError(null);
        })
        .catch((error) => {
          if (validationSequence.current !== sequence) return;
          setValidation(null);
          setValidatedSignature("");
          setValidationError(errorMessage(error));
        })
        .finally(() => {
          if (validationSequence.current === sequence) setValidating(false);
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [blueprint]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedDraft) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [hasUnsavedDraft]);

  useEffect(() => {
    const guard = () => {
      if (!hasUnsavedDraft) return true;
      return window.confirm("Tenés cambios sin guardar. ¿Salir igual?");
    };
    onDirtyGuard(guard);
    return () => onDirtyGuard(null);
  }, [hasUnsavedDraft, onDirtyGuard]);

  const [flowNodes, setFlowNodes] = useState<ScenarioFlowNode[]>([]);

  useEffect(() => {
    if (!blueprint) {
      setFlowNodes([]);
      return;
    }
    setFlowNodes((current) => {
      const byId = new Map(current.map((node) => [node.id, node]));
      return blueprint.modules.map((module, index) => {
        const existing = byId.get(module.id);
        const app = apps.find((candidate) => candidate.id === module.app);
        return {
          ...existing,
          id: module.id,
          type: "scenario" as const,
          position: module.position ?? existing?.position ?? { x: 80 + index * 220, y: 160 },
          data: {
            module,
            title: moduleDisplayName(apps, module),
            appName: app?.name ?? module.app,
          },
        };
      });
    });
  }, [apps, blueprint]);

  const flowEdges = useMemo<Edge[]>(() =>
    (blueprint?.connections ?? []).map((connection) => ({
      id: connection.id,
      source: connection.from,
      target: connection.to,
      animated: true,
      selected: connection.id === selectedConnectionId,
    })), [blueprint, selectedConnectionId]);

  useEffect(() => {
    if (selectedConnectionId && !blueprint?.connections.some((connection) => connection.id === selectedConnectionId)) {
      setSelectedConnectionId(null);
    }
  }, [blueprint, selectedConnectionId]);

  useEffect(() => {
    if (!flowInstance || !blueprint) return;
    const timer = window.setTimeout(() => {
      void flowInstance.fitView({ padding: 0.22, duration: 180 });
    }, 30);
    return () => window.clearTimeout(timer);
  }, [flowInstance, blueprint?.modules.length]);

  const availablePalette = useMemo(() => paletteModules(apps), [apps]);
  const validationIssues = validation ? validationMessages(validation) : validationError ? [validationError] : [];
  const validationMatchesDraft = Boolean(blueprint && validatedSignature === blueprintSignature);
  const editorLocked = saving || metadataSaving || running;
  const canSave = Boolean(
    blueprint && blueprintDirty && validationMatchesDraft && !parameterError && !validating && validation?.valid && !editorLocked,
  );
  const canRun = Boolean(
    scenario && blueprint && !blueprintDirty && validationMatchesDraft && !parameterError && validation?.valid && !running && !editorLocked,
  );

  const updateModule = useCallback((id: string, updater: (module: BlueprintModule) => BlueprintModule) => {
    if (editorLocked) return;
    setBlueprint((current) => current ? {
      ...current,
      modules: current.modules.map((module) => module.id === id ? updater(module) : module),
    } : current);
  }, [editorLocked]);

  function onNodesChange(changes: NodeChange<ScenarioFlowNode>[]) {
    if (!blueprint || editorLocked) return;
    setFlowNodes((current) => applyNodeChanges(changes, current));
    const removed = new Set(changes.filter((change) => change.type === "remove").map((change) => change.id));
    const positions = new Map<string, { x: number; y: number }>();
    for (const change of changes) {
      if (change.type === "position" && change.position) {
        positions.set(change.id, change.position);
      }
    }
    setBlueprint((current) => {
      if (!current) return current;
      const afterRemoval = removed.size > 0 ? removeModules(current, removed) : current;
      return {
        ...afterRemoval,
        modules: afterRemoval.modules.map((module) => ({
          ...module,
          position: positions.get(module.id) ?? module.position,
        })),
      };
    });
    if (selectedModuleId && removed.has(selectedModuleId)) setSelectedModuleId(null);
  }

  function onEdgesChange(changes: EdgeChange<Edge>[]) {
    if (editorLocked) return;
    let nextSelectedConnectionId = selectedConnectionId;
    for (const change of changes) {
      if (change.type !== "select") continue;
      if (change.selected) nextSelectedConnectionId = change.id;
      else if (nextSelectedConnectionId === change.id) nextSelectedConnectionId = null;
    }
    setSelectedConnectionId(nextSelectedConnectionId);
    const removed = new Set(changes.filter((change) => change.type === "remove").map((change) => change.id));
    if (removed.size === 0) return;
    setBlueprint((current) => current ? {
      ...current,
      connections: current.connections.filter((connection) => !removed.has(connection.id)),
    } : current);
    if (nextSelectedConnectionId && removed.has(nextSelectedConnectionId)) setSelectedConnectionId(null);
  }

  function removeSelectedConnection() {
    if (editorLocked || !selectedConnectionId) return;
    const id = selectedConnectionId;
    setBlueprint((current) => current ? {
      ...current,
      connections: current.connections.filter((connection) => connection.id !== id),
    } : current);
    setSelectedConnectionId(null);
  }

  function onConnect(connection: Connection) {
    if (editorLocked || !connection.source || !connection.target) return;
    setBlueprint((current) => current ? connectBlueprint(current, connection.source!, connection.target!) : current);
  }

  function addPaletteModule(appId: string, moduleId: string) {
    if (editorLocked) return;
    const item = availablePalette.find(({ app, module }) => app.id === appId && module.id === moduleId);
    if (!item) return;
    if (item.module.kind === "trigger" && blueprint?.modules.some((module) => module.kind === "trigger")) return;
    setBlueprint((current) => current ? addModuleToBlueprint(current, item) : current);
  }

  function changeParameterDraft(value: string) {
    if (editorLocked) return;
    setParameterDraft(value);
    if (!selectedModuleId) return;
    try {
      const parsed = JSON.parse(value) as JsonValue;
      if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
        throw new Error("Los parámetros deben ser un objeto JSON");
      }
      setParameterError(null);
      updateModule(selectedModuleId, (module) => ({ ...module, parameters: parsed }));
    } catch (error) {
      setParameterError(error instanceof Error ? error.message : "JSON inválido");
    }
  }

  function changeManifestParameter(name: string, value: JsonValue) {
    if (!selectedModuleId || !selectedModule || editorLocked) return;
    const parameters = { ...selectedModule.parameters, [name]: value };
    setParameterDraft(JSON.stringify(parameters, null, 2));
    setParameterError(null);
    updateModule(selectedModuleId, (module) => ({ ...module, parameters }));
  }

  async function saveBlueprint() {
    if (!scenario || !blueprint || !canSave) return;
    const snapshot = blueprint;
    try {
      setSaving(true);
      const freshValidation = await api.validateBlueprint(snapshot);
      if (!freshValidation.valid) {
        setValidation(freshValidation);
        setValidatedSignature(JSON.stringify(snapshot));
        return;
      }
      const updated = await api.updateScenario(scenario.id, {
        blueprint: snapshot,
        expectedRevision: scenario.revision,
      });
      setScenario(updated);
      setBlueprint(updated.blueprint);
      setSavedSignature(JSON.stringify(updated.blueprint));
      setVersions(await api.listVersions(updated.id));
      await onChanged();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  async function saveName() {
    if (!scenario || editorLocked) return;
    const nextName = nameDraft.trim();
    if (!nextName || nextName === scenario.name) return;
    try {
      setMetadataSaving(true);
      const updated = await api.updateScenario(scenario.id, { name: nextName, expectedRevision: scenario.revision });
      setScenario(updated);
      setNameDraft(updated.name);
      await onChanged();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setMetadataSaving(false);
    }
  }

  async function toggleActive() {
    if (!scenario || editorLocked) return;
    try {
      setMetadataSaving(true);
      const updated = await api.updateScenario(scenario.id, {
        active: !scenario.active,
        expectedRevision: scenario.revision,
      });
      setScenario(updated);
      await onChanged();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setMetadataSaving(false);
    }
  }

  async function runOnce() {
    if (!scenario || !canRun) return;
    let input: unknown;
    try {
      input = JSON.parse(runInput);
      setRunInputError(null);
    } catch {
      setRunInputError("El input de Run once no es JSON válido");
      return;
    }
    try {
      setRunning(true);
      setRunError(null);
      setRunResult(null);
      setRunResult(await api.runScenario(scenario.id, input, scenario.currentVersion));
    } catch (error) {
      setRunError(errorMessage(error));
    } finally {
      setRunning(false);
    }
  }

  function exportBlueprint() {
    if (!scenario || !blueprint || editorLocked || blueprintDirty || parameterError) return;
    const blob = new Blob([JSON.stringify(blueprint, null, 2)], { type: "application/json" });
    downloadBlob(blob, `${scenario.name.replace(/[^a-z0-9-_]+/gi, "-")}.blueprint.json`);
  }

  if (!scenario || !blueprint) return <div className="loading-state">Abriendo escenario…</div>;

  return (
    <div className="editor-page">
      <header className="editor-toolbar">
        <button className="icon-button" aria-label="Volver" disabled={editorLocked} onClick={onBack}>←</button>
        <div className="scenario-title-editor">
          <input aria-label="Nombre del escenario" disabled={editorLocked} value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} />
          <button className="text-button" disabled={editorLocked || !nameDraft.trim() || nameDraft.trim() === scenario.name} onClick={() => void saveName()}>Renombrar</button>
        </div>
        <div className="toolbar-meta">
          <span className="version-pill">v{scenario.currentVersion}</span>
          <span className="version-pill revision-pill">r{scenario.revision}</span>
          {hasUnsavedDraft && <span className="dirty-pill">Cambios sin guardar</span>}
          <label className="switch-label">
            <input type="checkbox" disabled={editorLocked} checked={scenario.active} onChange={() => void toggleActive()} />
            {scenario.active ? "Activo" : "Inactivo"}
          </label>
        </div>
        <div className="toolbar-actions">
          <button
            className="button secondary"
            disabled={editorLocked || blueprintDirty || parameterError !== null}
            title={blueprintDirty || parameterError ? "Guardá o descartá el draft antes de exportar" : undefined}
            onClick={exportBlueprint}
          >Exportar</button>
          <button className="button primary" disabled={!canSave} onClick={() => void saveBlueprint()}>{saving ? "Guardando…" : "Guardar"}</button>
        </div>
      </header>

      <div className="editor-workspace">
        <aside className="palette-panel">
          <h3>Módulos</h3>
          <p>La palette viene del registro de apps del backend.</p>
          <div className="palette-items">
            {availablePalette.map(({ app, module }) => {
              const triggerBlocked = module.kind === "trigger" && blueprint.modules.some((candidate) => candidate.kind === "trigger");
              return (
                <button
                  key={`${app.id}:${module.id}`}
                  className="palette-item"
                  data-app-id={app.id}
                  data-module-id={module.id}
                  disabled={editorLocked || triggerBlocked}
                  onClick={() => addPaletteModule(app.id, module.id)}
                >
                  <strong>{module.name}</strong>
                  <span>{app.name}</span>
                  <small>{module.kind}{triggerBlocked ? " · ya existe trigger" : ""}</small>
                </button>
              );
            })}
          </div>
          <div className="reserved-note">
            Router, filtros, iterator y aggregator ya existen en el blueprint, pero se mantienen fuera de la palette hasta que el engine soporte su semántica.
          </div>
          <div className="versions-box">
            <strong>Versiones</strong>
            <div>{versions.map((version) => <span key={version.version}>v{version.version}</span>)}</div>
          </div>
        </aside>

        <section className="canvas-area" aria-label="Canvas de escenario">
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            onInit={setFlowInstance}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_event, node) => {
              setSelectedModuleId(node.id);
              setSelectedConnectionId(null);
            }}
            onEdgeClick={(_event, edge) => {
              setSelectedConnectionId(edge.id);
              setSelectedModuleId(null);
            }}
            onPaneClick={() => {
              setSelectedModuleId(null);
              setSelectedConnectionId(null);
            }}
            nodesDraggable={!editorLocked}
            nodesConnectable={!editorLocked}
            fitView
            deleteKeyCode={editorLocked ? null : ["Backspace", "Delete"]}
          >
            <Background gap={18} size={1} />
            <MiniMap pannable zoomable />
            <Controls />
          </ReactFlow>
          <div className={`validation-strip ${validation?.valid ? "is-valid" : "is-invalid"}`}>
            {validating ? (
              <span>Validando blueprint…</span>
            ) : validation?.valid ? (
              <span>Blueprint válido · listo para guardar/ejecutar</span>
            ) : (
              <div>
                <strong>Blueprint inválido</strong>
                {validationIssues.length > 0 && <span>{validationIssues[0]}</span>}
              </div>
            )}
          </div>
        </section>

        <aside className="inspector-panel">
          {selectedModule ? (
            <>
              <div className="inspector-heading">
                <div>
                  <span>Módulo {selectedModule.number}</span>
                  <h3>{moduleDisplayName(apps, selectedModule)}</h3>
                </div>
                <label className="switch-label">
                  <input
                    type="checkbox"
                    disabled={editorLocked}
                    checked={selectedModule.enabled}
                    onChange={(event) => updateModule(selectedModule.id, (module) => ({ ...module, enabled: event.target.checked }))}
                  />
                  {selectedModule.enabled ? "On" : "Off"}
                </label>
              </div>
              <label className="field-label">
                Nombre visible
                <input
                  disabled={editorLocked}
                  value={selectedModule.name ?? ""}
                  onChange={(event) => updateModule(selectedModule.id, (module) => ({ ...module, name: event.target.value || undefined }))}
                />
              </label>
              {selectedModuleManifest && (() => {
                const appAuthRequiresConnection = selectedAppManifest
                  ? authDefinitions(selectedAppManifest).some((auth) => auth.type !== "none")
                  : false;
                const connectionMode = selectedModuleManifest.connection ?? (appAuthRequiresConnection ? "required" : "none");
                if (connectionMode === "none") return null;
                return (
                  <div className="module-connection-field">
                    <label className="field-label">
                      Conexión {connectionMode === "required" ? "*" : "(opcional)"}
                      <select
                        aria-label="Conexión del módulo"
                        disabled={editorLocked}
                        value={selectedModule.connectionId ?? ""}
                        onChange={(event) => updateModule(selectedModule.id, (module) => ({ ...module, connectionId: event.target.value || undefined }))}
                      >
                        <option value="">Sin conexión</option>
                        {compatibleConnections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name} · {connection.authType}</option>)}
                      </select>
                    </label>
                    <button className="text-button" disabled={editorLocked} onClick={() => setShowConnections(true)}>Nueva / editar conexión</button>
                  </div>
                );
              })()}
              {selectedModuleManifest?.input?.length ? (
                <div className="manifest-fields">
                  <strong>Configuración</strong>
                  {selectedModuleManifest.input.map((field) => {
                    const value = selectedModule.parameters[field.name] ?? field.default ?? "";
                    if (field.type === "boolean") {
                      return <label className="switch-label manifest-field" key={field.name}><input type="checkbox" disabled={editorLocked} checked={value === true} onChange={(event) => changeManifestParameter(field.name, event.target.checked)} />{field.label}</label>;
                    }
                    if (field.type === "object" || field.type === "array" || field.type === "any") {
                      return <label className="field-label" key={`${selectedModule.id}:${field.name}`}>{field.label}
                        <textarea
                          aria-label={field.label}
                          disabled={editorLocked}
                          defaultValue={typeof value === "string" ? value : JSON.stringify(value, null, 2)}
                          onBlur={(event) => {
                            const raw = event.target.value;
                            try {
                              changeManifestParameter(field.name, JSON.parse(raw) as JsonValue);
                            } catch {
                              if (field.type === "any") changeManifestParameter(field.name, raw);
                              else setParameterError(`${field.label} debe ser JSON válido`);
                            }
                          }}
                        />
                      </label>;
                    }
                    if (field.options?.length) {
                      return <label className="field-label" key={field.name}>{field.label}<select aria-label={field.label} disabled={editorLocked} value={String(value)} onChange={(event) => changeManifestParameter(field.name, event.target.value)}>{field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>;
                    }
                    return <label className="field-label" key={field.name}>{field.label}
                      {field.multiline ? <textarea aria-label={field.label} disabled={editorLocked} value={String(value)} onChange={(event) => changeManifestParameter(field.name, event.target.value)} /> : <input aria-label={field.label} disabled={editorLocked} value={String(value)} onChange={(event) => {
                        const raw = event.target.value;
                        const next: JsonValue = field.type === "number" && !raw.includes("{{") && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
                        changeManifestParameter(field.name, next);
                      }} />}
                    </label>;
                  })}
                </div>
              ) : null}
              <label className="field-label grow-field">
                Parámetros JSON avanzados
                <textarea
                  aria-label="Parámetros JSON avanzados"
                  disabled={editorLocked}
                  spellCheck={false}
                  value={parameterDraft}
                  onChange={(event) => changeParameterDraft(event.target.value)}
                />
              </label>
              {parameterError && <div className="inline-error" role="alert">{parameterError}</div>}
              <div className="mapping-help">
                <strong>Mappings</strong>
                <code>{"{{1.field}}"}</code>
                <code>{"Hola {{1.name}}"}</code>
                <p>Usá el número de un módulo anterior. El backend valida que exista y esté aguas arriba.</p>
              </div>
              <button
                className="button danger"
                disabled={editorLocked}
                onClick={() => {
                  if (editorLocked) return;
                  setBlueprint((current) => current ? removeModules(current, new Set([selectedModule.id])) : current);
                  setSelectedModuleId(null);
                }}
              >
                Eliminar módulo
              </button>
            </>
          ) : selectedConnection ? (
            <div className="connection-inspector">
              <div className="inspector-heading">
                <div>
                  <span>Conexión seleccionada</span>
                  <h3>
                    Módulo {blueprint.modules.find((module) => module.id === selectedConnection.from)?.number ?? "?"}
                    {" → "}
                    Módulo {blueprint.modules.find((module) => module.id === selectedConnection.to)?.number ?? "?"}
                  </h3>
                </div>
              </div>
              <p>Podés eliminarla desde acá o con Delete/Backspace.</p>
              <button className="button danger" disabled={editorLocked} onClick={removeSelectedConnection}>Eliminar conexión</button>
            </div>
          ) : (
            <div className="inspector-empty">Seleccioná un módulo para editarlo.</div>
          )}
        </aside>
      </div>

      <section className="run-panel">
        <div className="run-input-column">
          <div className="run-panel-heading">
            <div>
              <h3>Run once</h3>
              <p>Ejecuta la versión guardada contra el engine real.</p>
            </div>
            <button className="button run-button" disabled={!canRun} onClick={() => void runOnce()}>
              {running ? "Ejecutando…" : "▶ Ejecutar"}
            </button>
          </div>
          <textarea aria-label="Input de Run once" spellCheck={false} value={runInput} onChange={(event) => setRunInput(event.target.value)} />
          {(blueprintDirty || parameterError) && <div className="inline-warning">Guardá los cambios antes de ejecutar.</div>}
          {runInputError && <div className="inline-error" role="alert">{runInputError}</div>}
          {runError && <div className="inline-error" role="alert">{runError}</div>}
        </div>
        <div className="run-result-column">
          {!runResult ? (
            <div className="run-placeholder">El resultado y los pasos aparecerán acá.</div>
          ) : (
            <>
              <div className="run-success-line">
                <strong>Success</strong>
                <span>{runResult.operations} operaciones · {runResult.durationMs} ms · v{runResult.scenarioVersion}</span>
              </div>
              <details open>
                <summary>Output final</summary>
                <pre>{JSON.stringify(runResult.outputBundles, null, 2)}</pre>
              </details>
              <div className="step-list">
                {runResult.steps.map((step) => (
                  <details key={`${step.moduleId}:${step.startedAt}`}>
                    <summary>
                      <span>Módulo {step.moduleNumber}</span>
                      <strong>{step.status}</strong>
                      <small>{step.durationMs} ms</small>
                    </summary>
                    <div className="step-io">
                      <div><span>Input</span><pre>{JSON.stringify(step.inputBundles, null, 2)}</pre></div>
                      <div><span>Output</span><pre>{JSON.stringify(step.outputBundles, null, 2)}</pre></div>
                    </div>
                  </details>
                ))}
              </div>
            </>
          )}
        </div>
      </section>

      {validationIssues.length > 1 && (
        <section className="validation-detail-panel">
          <strong>Problemas del blueprint</strong>
          <ul>{validationIssues.map((issue, index) => <li key={`${issue}-${index}`}>{issue}</li>)}</ul>
        </section>
      )}
      {showConnections && (
        <div className="modal-backdrop" role="dialog" aria-label="Gestionar conexiones">
          <div className="connections-modal">
            <div className="modal-heading"><strong>Gestionar conexiones</strong><button className="icon-button" aria-label="Cerrar conexiones" onClick={() => setShowConnections(false)}>×</button></div>
            <ConnectionsPanel
              apps={apps}
              connections={connections}
              initialAppId={selectedModule?.app}
              onRefresh={onConnectionsChanged}
              onError={(message) => onError(message)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
