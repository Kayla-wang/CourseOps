import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createSendCourseEmailTool,
  createWriteReleaseTicketTool,
} from "../src/tools/sensitive.js";
import { createSearchKnowledgeBaseTool } from "../src/tools/knowledge.js";
import { createGetOrderMetricsTool } from "../src/tools/metrics.js";
import { resolvePaths } from "../src/config.js";

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "courseops-tools-"));
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return JSON.parse(value) as Record<string, unknown>;
  return value as Record<string, unknown>;
}

test("write_release_ticket：生成工单文件与规范 ID", async () => {
  const workspace = makeWorkspace();
  const tool = createWriteReleaseTicketTool(workspace);

  const result = asObject(
    await tool.invoke({
      courseId: "CRS-103",
      version: "1.2.0",
      channel: "internal",
      notes: "上线前评审",
    })
  );

  const ticketId = String(result.ticketId);
  assert.match(ticketId, /^REL-\d{8}-[0-9A-F]{6}$/);
  assert.equal(result.status, "created");

  const filePath = path.join(workspace, "releases", `${ticketId}.json`);
  assert.ok(fs.existsSync(filePath));
  const ticket = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  assert.equal(ticket.courseId, "CRS-103");
  assert.equal(ticket.version, "v1.2.0");
  assert.equal(ticket.channel, "internal");
  assert.equal(ticket.status, "created");
});

test("write_release_ticket：版本号格式非法时拒绝执行", async () => {
  const tool = createWriteReleaseTicketTool(makeWorkspace());
  await assert.rejects(
    () => tool.invoke({ courseId: "CRS-103", version: "1.0", channel: "internal" }),
    /版本号/
  );
});

test("send_course_email：写入本地 outbox 而不是真实发送", async () => {
  const workspace = makeWorkspace();
  const tool = createSendCourseEmailTool(workspace);

  const result = asObject(
    await tool.invoke({
      to: "learner@example.com",
      subject: "课程上线通知",
      body: "你好，课程已上线。",
      courseId: "CRS-103",
    })
  );

  const messageId = String(result.messageId);
  assert.match(messageId, /^MSG-\d{8}-[0-9A-F]{6}$/);
  assert.equal(result.status, "queued");

  const filePath = path.join(workspace, "outbox", `${messageId}.json`);
  const message = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  assert.equal(message.transport, "outbox-file");
  assert.equal(message.to, "learner@example.com");
});

test("send_course_email：邮箱格式非法时拒绝执行", async () => {
  const tool = createSendCourseEmailTool(makeWorkspace());
  await assert.rejects(
    () => tool.invoke({ to: "not-an-email", subject: "标题", body: "正文" }),
    /Invalid|invalid|email/i
  );
});

test("search_knowledge_base：工具封装返回命中列表", async () => {
  const paths = resolvePaths();
  const tool = createSearchKnowledgeBaseTool(paths.knowledge);

  const result = asObject(await tool.invoke({ query: "退款率 口径", topK: 2 }));
  const hits = result.hits as Array<{ path: string }>;
  assert.ok(Array.isArray(hits));
  assert.equal(hits[0]?.path, "metrics-glossary.md");
  assert.ok(hits.length <= 2);
});

test("get_order_metrics：未知课程返回错误结果而不是抛异常", async () => {
  const tool = createGetOrderMetricsTool(resolvePaths().ordersFile);
  const result = asObject(await tool.invoke({ courseId: "NO-SUCH" }));
  assert.match(String(result.error), /unknown_course: NO-SUCH; known: CRS-101/);
  assert.ok(result.hint);
});

test("get_order_metrics：工具返回真实订单指标", async () => {
  const paths = resolvePaths();
  const tool = createGetOrderMetricsTool(paths.ordersFile);

  const result = asObject(await tool.invoke({ periodDays: "all", granularity: "month" }));
  const totals = result.totals as Record<string, number | undefined>;
  assert.ok((totals.orders ?? 0) >= 30);
  assert.ok((totals.paidRevenue ?? 0) > 0);
  assert.ok((result.byCourse as unknown[]).length >= 4);
});
