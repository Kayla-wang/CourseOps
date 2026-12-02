import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { readModelSettings, type CourseOpsPaths } from "../config.js";
import { resolveInterrupts } from "../agent.js";
import type { DecisionDto, HealthInfo } from "./events.js";
import { isTextFile, listWorkspaceFiles, resolveWorkspaceFile } from "./files.js";
import type { SessionManager } from "./sessions.js";

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_MESSAGE_CHARS = 8000;

function parseDecisions(value: unknown): DecisionDto[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: DecisionDto[] = [];
  for (const raw of value) {
    const item = raw as { type?: unknown; message?: unknown };
    if (item?.type !== "approve" && item?.type !== "reject") return null;
    out.push({
      type: item.type,
      message: typeof item.message === "string" ? item.message.slice(0, 500) : undefined,
    });
  }
  return out;
}

export function createApp(manager: SessionManager, paths: CourseOpsPaths): Hono {
  const app = new Hono();

  app.get("/api/health", (c) => {
    const settings = readModelSettings();
    const info: HealthInfo = {
      ok: true,
      model: settings.model,
      keyConfigured: Boolean(settings.apiKey),
      requireTicketApproval: "write_release_ticket" in resolveInterrupts(),
    };
    return c.json(info);
  });

  app.get("/api/sessions", (c) => c.json(manager.list()));

  app.post("/api/sessions", (c) => c.json(manager.create(), 201));

  app.get("/api/sessions/:id", (c) => {
    const detail = manager.get(c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "会话不存在" }, 404);
  });

  app.delete("/api/sessions/:id", (c) => {
    const id = c.req.param("id");
    if (!manager.has(id)) return c.json({ error: "会话不存在" }, 404);
    return manager.delete(id) ? c.json({ ok: true }) : c.json({ error: "会话正在运行，无法删除" }, 409);
  });

  app.post("/api/sessions/:id/messages", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text : "";
    if (text.length > MAX_MESSAGE_CHARS) {
      return c.json({ error: `消息过长（上限 ${MAX_MESSAGE_CHARS} 字）` }, 413);
    }
    const result = manager.send(c.req.param("id"), text);
    if (result.ok) return c.json({ ok: true }, 202);
    return c.json({ error: result.reason }, result.reason === "会话不存在" ? 404 : 409);
  });

  app.post("/api/sessions/:id/approvals/:requestId", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { decisions?: unknown } | null;
    const decisions = parseDecisions(body?.decisions);
    if (!decisions) return c.json({ error: "decisions 格式不正确" }, 400);
    const result = manager.decide(c.req.param("id"), c.req.param("requestId"), decisions);
    return result.ok ? c.json({ ok: true }) : c.json({ error: result.reason }, 409);
  });

  app.post("/api/sessions/:id/cancel", (c) => {
    return manager.cancel(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "当前没有运行中的任务" }, 409);
  });

  /** SSE：先补发 afterSeq 之后的历史事件，再推送实时事件与 token 增量。 */
  app.get("/api/sessions/:id/stream", (c) => {
    const id = c.req.param("id");
    if (!manager.has(id)) return c.json({ error: "会话不存在" }, 404);
    const afterSeq = Number(c.req.query("after") ?? "0") || 0;

    return streamSSE(c, async (stream) => {
      let lastSent = afterSeq;
      const queue: Array<{ name: string; data: string }> = [];
      let wake: (() => void) | null = null;
      const push = (name: string, data: string) => {
        queue.push({ name, data });
        wake?.();
      };

      // 先订阅再补发历史，避免两者之间漏事件；用 seq 去重
      const unsubscribe = manager.subscribe(id, (message) => {
        if (message.kind === "delta") push("delta", JSON.stringify(message.delta));
        else push("event", JSON.stringify(message.stored));
      });
      for (const stored of manager.eventsAfter(id, afterSeq)) {
        push("event", JSON.stringify(stored));
      }

      let closed = false;
      stream.onAbort(() => {
        closed = true;
        wake?.();
      });

      try {
        while (!closed) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              setTimeout(resolve, 15000);
            });
            wake = null;
            if (queue.length === 0 && !closed) {
              await stream.writeSSE({ event: "ping", data: "" });
            }
            continue;
          }
          const item = queue.shift()!;
          if (item.name === "event") {
            const seq = (JSON.parse(item.data) as { seq: number }).seq;
            if (seq <= lastSent) continue;
            lastSent = seq;
          }
          await stream.writeSSE({ event: item.name, data: item.data });
        }
      } finally {
        unsubscribe?.();
      }
    });
  });

  app.get("/api/files", (c) => c.json(listWorkspaceFiles(paths.workspace)));

  app.get("/api/files/content", (c) => {
    const requested = c.req.query("path") ?? "";
    const file = resolveWorkspaceFile(paths.workspace, requested);
    if (!file) return c.json({ error: "文件不存在或不允许访问" }, 404);
    const stat = fs.statSync(file);
    if (!isTextFile(file)) return c.json({ error: "该类型文件不支持预览" }, 415);
    if (stat.size > MAX_PREVIEW_BYTES) return c.json({ error: "文件过大，不支持预览" }, 413);
    return c.json({ path: requested, content: fs.readFileSync(file, "utf8") });
  });

  app.get("/api/files/download", (c) => {
    const requested = c.req.query("path") ?? "";
    const file = resolveWorkspaceFile(paths.workspace, requested);
    if (!file) return c.json({ error: "文件不存在或不允许访问" }, 404);
    const name = encodeURIComponent(path.basename(file));
    return new Response(fs.readFileSync(file), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${name}`,
      },
    });
  });

  return app;
}
