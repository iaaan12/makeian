import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

export async function registerWebUi(app: FastifyInstance): Promise<boolean> {
  const webDist = resolve(process.cwd(), "web", "dist");
  const indexPath = resolve(webDist, "index.html");
  const assetsPath = resolve(webDist, "assets");
  if (!existsSync(indexPath) || !existsSync(assetsPath)) return false;

  await app.register(fastifyStatic, {
    root: assetsPath,
    prefix: "/assets/",
    decorateReply: true,
  });
  const indexHtml = readFileSync(indexPath, "utf8");
  app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(indexHtml));
  return true;
}
