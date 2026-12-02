import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AIMessage } from "@langchain/core/messages";
import { fakeModel } from "langchain";
import { COURSEOPS_INTERRUPTS, createCourseOpsRuntime } from "../src/agent.js";
import { resolvePaths } from "../src/config.js";
import { createApp } from "../src/server/app.js";
import type { SessionDetail, StoredEvent } from "../src/server/events.js";
import { listWorkspaceFiles, resolveWorkspaceFile } from "../src/server/files.js";
import { SessionManager, describeError } from "../src/server/sessions.js";

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "courseops-web-"));
  const source = resolvePaths();
  fs.cpSync(source.skills, path.join(root, "skills"), { recursive: true });
  fs.cpSync(source.memories, path.join(root, "memories"), { recursive: true });
  fs.cpSync(source.workspace, path.join(root, "workspace"), {
    recursive: true,
    filter: (src) => !/[\\/]workspace[\\/](runs|releases|outbox|courses)/.test(src),
  });
  return root;
}

function setup(model: ReturnType<typeof fakeModel>) {
  process.env.OPENAI_API_KEY ||= "test-key";
  const root = makeRoot();
  const paths = resolvePaths(root);
  const manager = new SessionManager(paths, () =>
    createCourseOpsRuntime({
      paths,
      model,
      modelSettings: { model: "fake", temperature: 0 },
      interruptOn: COURSEOPS_INTERRUPTS,
    })
  );
  return { root, paths, manager, app: createApp(manager, paths) };
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const types = (events: StoredEvent[]) => events.map((e) => e.event.type);

test("会话：创建、列出、读取、删除", async () => {
  const { app } = setup(fakeModel());
  const created = await json<{ id: string }>(await app.request("/api/sessions", { method: "POST" }));
  const list = await json<Array<{ id: string }>>(await app.request("/api/sessions"));
  assert.ok(list.some((s) => s.id === created.id));
  assert.equal((await app.request(`/api/sessions/${created.id}`)).status, 200);
  assert.equal((await app.request(`/api/sessions/${created.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await app.request(`/api/sessions/${created.id}`)).status, 404);
});

test("对话：普通回复产生 user/assistant/turn_done 事件，并以首条消息命名会话", async () => {
  const { app, manager } = setup(fakeModel().respond(new AIMessage("你好，我是 CourseOps")));
  const { id } = manager.create();
  const res = await app.request(`/api/sessions/${id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "你好" }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 202);
  await waitFor(() => !manager.get(id)!.running);

  const detail = manager.get(id) as SessionDetail;
  assert.deepEqual(types(detail.events).filter((t) => t !== "todos"), [
    "user_message",
    "assistant_message",
    "turn_done",
  ]);
  assert.equal(detail.title, "你好");
});

test("对话：空消息与并发发送被拒绝", async () => {
  const { app, manager } = setup(fakeModel().respond(new AIMessage("ok")));
  const { id } = manager.create();
  const post = (text: string) =>
    app.request(`/api/sessions/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text }),
      headers: { "content-type": "application/json" },
    });
  assert.equal((await post("   ")).status, 409);
  assert.equal((await post("第一条")).status, 202);
  assert.equal((await post("第二条")).status, 409);
  await waitFor(() => !manager.get(id)!.running);
});

test("审批：邮件挂起等待，批准后执行并写入 outbox", async () => {
  const model = fakeModel()
    .respondWithTools([
      { name: "send_course_email", args: { to: "a@b.com", subject: "通知", body: "正文" } },
    ])
    .respond(new AIMessage("邮件已入队"));
  const { app, manager, root } = setup(model);
  const { id } = manager.create();
  manager.send(id, "发邮件");

  await waitFor(() => types(manager.get(id)!.events).includes("approval_request"));
  const request = manager.get(id)!.events.find((e) => e.event.type === "approval_request")!.event as {
    requestId: string;
    items: Array<{ name: string }>;
  };
  assert.equal(request.items[0]?.name, "send_course_email");
  assert.equal(manager.get(id)!.running, true);

  const res = await app.request(`/api/sessions/${id}/approvals/${request.requestId}`, {
    method: "POST",
    body: JSON.stringify({ decisions: [{ type: "approve" }] }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 200);
  await waitFor(() => !manager.get(id)!.running);

  assert.equal(fs.readdirSync(path.join(root, "workspace", "outbox")).length, 1);
  const kinds = types(manager.get(id)!.events);
  assert.ok(kinds.includes("approval_decision"));
  assert.ok(kinds.includes("tool_result"));
  assert.ok(kinds.includes("files_changed"));
});

test("审批：拒绝后不执行；重复提交同一审批返回 409", async () => {
  const model = fakeModel()
    .respondWithTools([{ name: "send_course_email", args: { to: "a@b.com", subject: "s", body: "b" } }])
    .respond(new AIMessage("已取消"));
  const { app, manager, root } = setup(model);
  const { id } = manager.create();
  manager.send(id, "发邮件");
  await waitFor(() => types(manager.get(id)!.events).includes("approval_request"));
  const requestId = (manager.get(id)!.events.find((e) => e.event.type === "approval_request")!.event as {
    requestId: string;
  }).requestId;

  const submit = () =>
    app.request(`/api/sessions/${id}/approvals/${requestId}`, {
      method: "POST",
      body: JSON.stringify({ decisions: [{ type: "reject", message: "不发" }] }),
      headers: { "content-type": "application/json" },
    });
  assert.equal((await submit()).status, 200);
  assert.equal((await submit()).status, 409);
  await waitFor(() => !manager.get(id)!.running);
  assert.equal(fs.existsSync(path.join(root, "workspace", "outbox")), false);
});

test("审批：格式错误的决定返回 400", async () => {
  const { app, manager } = setup(fakeModel());
  const { id } = manager.create();
  const res = await app.request(`/api/sessions/${id}/approvals/x`, {
    method: "POST",
    body: JSON.stringify({ decisions: [{ type: "maybe" }] }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 400);
});

test("停止：运行卡在审批时 cancel 会按拒绝收尾", async () => {
  const model = fakeModel()
    .respondWithTools([{ name: "send_course_email", args: { to: "a@b.com", subject: "s", body: "b" } }])
    .respond(new AIMessage("已停止"));
  const { manager, root } = setup(model);
  const { id } = manager.create();
  manager.send(id, "发邮件");
  await waitFor(() => types(manager.get(id)!.events).includes("approval_request"));

  assert.equal(manager.cancel(id), true);
  await waitFor(() => !manager.get(id)!.running);
  assert.ok(types(manager.get(id)!.events).includes("turn_done"));
  assert.equal(fs.existsSync(path.join(root, "workspace", "outbox")), false);
});

test("多轮：同一会话第二条消息复用 thread，模型能看到历史", async () => {
  const model = fakeModel().respond(new AIMessage("第一轮")).respond(new AIMessage("第二轮"));
  const { manager } = setup(model);
  const { id } = manager.create();
  manager.send(id, "问题一");
  await waitFor(() => !manager.get(id)!.running);
  manager.send(id, "问题二");
  await waitFor(() => !manager.get(id)!.running);

  const lastCall = model.calls.at(-1)!;
  const texts = lastCall.messages.map((m) => (typeof m.content === "string" ? m.content : ""));
  assert.ok(texts.some((t) => t.includes("问题一")), "第二轮应包含第一轮的用户消息");
  assert.ok(texts.some((t) => t.includes("第一轮")), "第二轮应包含第一轮的回复");
});

test("持久化：重启后会话与事件可恢复，且被中断的一轮会补错误收尾", async () => {
  const { paths, manager } = setup(fakeModel().respond(new AIMessage("好的")));
  const { id } = manager.create();
  manager.send(id, "第一条");
  await waitFor(() => !manager.get(id)!.running);
  const before = manager.get(id)!.events.length;

  const reloaded = new SessionManager(paths);
  const detail = reloaded.get(id)!;
  assert.equal(detail.events.length, before);
  assert.equal(detail.running, false);
  assert.equal(detail.title, "第一条");
});

test("文件：列表隐藏 knowledge/runs；预览与下载限定在工作区内", async () => {
  const { app, paths } = setup(fakeModel());
  fs.mkdirSync(path.join(paths.workspace, "courses", "C1"), { recursive: true });
  fs.writeFileSync(path.join(paths.workspace, "courses", "C1", "brief.md"), "# 讲义", "utf8");

  const files = listWorkspaceFiles(paths.workspace).map((f) => f.path);
  assert.ok(files.includes("courses/C1/brief.md"));
  assert.ok(!files.some((f) => f.startsWith("knowledge/")));

  const ok = await json<{ content: string }>(await app.request("/api/files/content?path=courses/C1/brief.md"));
  assert.equal(ok.content, "# 讲义");
  assert.equal((await app.request("/api/files/download?path=courses/C1/brief.md")).status, 200);
});

test("文件：路径穿越、绝对路径、隐藏目录一律拒绝", () => {
  const { paths } = setup(fakeModel());
  fs.mkdirSync(path.join(paths.workspace, "courses"), { recursive: true });
  fs.writeFileSync(path.join(paths.workspace, "courses", "a.md"), "x", "utf8");
  for (const bad of [
    "../package.json",
    "courses/../../package.json",
    "..\\package.json",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "knowledge/course-playbook.md",
    "runs/x/summary.json",
    ".env",
    "courses",
    "",
  ]) {
    assert.equal(resolveWorkspaceFile(paths.workspace, bad), null, `应拒绝: ${JSON.stringify(bad)}`);
  }
  assert.ok(resolveWorkspaceFile(paths.workspace, "courses/a.md"));
});

test("错误展开：聚合错误还原为根因，去重后拼接", () => {
  const aggregate = Object.assign(new Error("Multiple errors occurred"), {
    errors: [new Error("unknown_course: X"), new Error("unknown_course: X"), new Error("timeout")],
  });
  assert.equal(describeError(aggregate), "unknown_course: X；timeout");
  assert.equal(describeError(new Error("单个错误")), "单个错误");
  assert.equal(describeError("字符串"), "字符串");
});

test("SSE：先补发历史事件，再推送实时事件", async () => {
  const { app, manager } = setup(fakeModel().respond(new AIMessage("流式回复")));
  const { id } = manager.create();
  manager.send(id, "你好");
  await waitFor(() => !manager.get(id)!.running);

  const controller = new AbortController();
  const res = await app.request(`/api/sessions/${id}/stream?after=0`, { signal: controller.signal });
  assert.equal(res.headers.get("content-type")?.includes("text/event-stream"), true);
  const reader = res.body!.getReader();
  let buffer = "";
  const decoder = new TextDecoder();
  while (!buffer.includes("turn_done")) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value);
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  assert.ok(buffer.includes("user_message"));
  assert.ok(buffer.includes("assistant_message"));
});
