import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { resolvePaths } from "../config.js";
import { createApp } from "./app.js";
import { SessionManager } from "./sessions.js";

const paths = resolvePaths();
const manager = new SessionManager(paths);
const app = createApp(manager, paths);

// 生产模式：托管 vite 构建产物（开发模式由 vite dev server 代理 /api）
const webDist = path.join(paths.root, "web", "dist");
if (fs.existsSync(webDist)) {
  app.use("/*", serveStatic({ root: path.relative(process.cwd(), webDist) || "." }));
  app.get("*", serveStatic({ path: path.relative(process.cwd(), path.join(webDist, "index.html")) }));
}

const port = Number(process.env.PORT ?? 3001);
// 只监听本机：这个服务没有登录鉴权，且会调用付费模型接口
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  console.log(`CourseOps Web 服务已启动：http://127.0.0.1:${info.port}`);
});
