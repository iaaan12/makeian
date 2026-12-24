import { resolve } from "node:path";
import { createDefaultAppRegistry } from "./apps/create-registry";
import { ScenarioService } from "./services/scenario-service";
import { LocalDatabase } from "./storage/database";
import { ExecutionRepository } from "./storage/execution-repository";
import { ScenarioRepository } from "./storage/scenario-repository";
import { ConnectionRepository } from "./connections/repository";
import { ConnectionService } from "./connections/service";
import { resolveMasterKey } from "./connections/master-key";

export interface RuntimeOptions {
  databasePath?: string;
  appsDirectory?: string;
  masterKey?: Buffer;
  masterKeyPath?: string;
}

export function createRuntime(input: string | RuntimeOptions = {} ) {
  const options: RuntimeOptions = typeof input === "string" ? { databasePath: input } : input;
  const databasePath = options.databasePath ?? process.env.MAKEIAN_DB_PATH ?? resolve(process.cwd(), ".data", "makeian.sqlite");
  const database = new LocalDatabase(databasePath);
  try {
    const scenarios = new ScenarioRepository(database);
    const executions = new ExecutionRepository(database);
    const registry = createDefaultAppRegistry(options.appsDirectory);
    const masterKeyInfo = options.masterKey
      ? { key: options.masterKey, source: "ephemeral" as const }
      : resolveMasterKey(database, databasePath, options.masterKeyPath);
    const connectionRepository = new ConnectionRepository(database, masterKeyInfo.key);
    connectionRepository.verifyMasterKey();
    const connections = new ConnectionService(connectionRepository, registry);
    const service = new ScenarioService(scenarios, executions, registry, connections);
    return { database, scenarios, executions, registry, connections, connectionRepository, masterKeyInfo, service };
  } catch (error) {
    database.close();
    throw error;
  }
}
