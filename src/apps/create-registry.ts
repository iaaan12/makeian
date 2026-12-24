import { coreApp } from "./builtin/core";
import { httpApp } from "./builtin/http";
import { databaseApp } from "./builtin/database";
import { smtpApp } from "./builtin/smtp";
import { AppRegistry } from "./registry";
import { loadAppsIntoRegistry } from "./loader";
import { resolve } from "node:path";

export function createDefaultAppRegistry(appsDirectory = resolve(process.cwd(), "apps")): AppRegistry {
  const registry = new AppRegistry();
  registry.register(coreApp);
  registry.register(httpApp);
  registry.register(databaseApp);
  registry.register(smtpApp);
  loadAppsIntoRegistry(registry, appsDirectory);
  return registry;
}
