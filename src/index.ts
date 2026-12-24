import { buildServer } from "./server/app";
import { registerWebUi } from "./server/web-ui";
import { createRuntime } from "./runtime";

const port = Number.parseInt(process.env.PORT ?? "3210", 10);
const host = process.env.HOST ?? "127.0.0.1";
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  throw new Error("Makeian is local-only and refuses to bind to a non-loopback HOST");
}
const runtime = createRuntime();
const server = buildServer(runtime.service, runtime.connections);

async function shutdown() {
  await server.close();
  runtime.database.close();
}

process.on("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => void shutdown().finally(() => process.exit(0)));

async function main() {
  const webUiAvailable = await registerWebUi(server);
  const address = await server.listen({ port, host });
  console.log(`Makeian listening at ${address}${webUiAvailable ? " (UI + API)" : " (API only; run Vite for UI)"}`);
}

void main().catch((error) => {
    console.error(error);
    runtime.database.close();
    process.exit(1);
  });
