import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AIMessage } from "@langchain/core/messages";
import { fakeModel } from "langchain";
import { COURSEOPS_INTERRUPTS, createCourseOpsRuntime } from "../src/agent.js";
import { resolvePaths } from "../src/config.js";
import { parseArgs } from "../src/index.js";
import { collectArtifacts, extractApprovalRequests, runCourseOpsTask } from "../src/runner.js";

function makeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "courseops-run-"));
  const source = resolvePaths();
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  fs.cpSync(source.skills, path.join(root, "skills"), { recursive: true });
  fs.cpSync(source.memories, path.join(root, "memories"), { recursive: true });
  fs.mkdirSync(path.join(root, "workspace", "knowledge"), { recursive: true });
  fs.cpSync(source.knowledge, path.join(root, "workspace", "knowledge"), { recursive: true });
  return root;
}

function readDirSafe(dir: string): string[] {
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test("extractApprovalRequests：解析 HITLRequest 批量形态", () => {
  const requests = extractApprovalRequests([
    {
      value: {
        actionRequests: [{ name: "write_release_ticket", args: { courseId: "CRS-103" } }],
        reviewConfigs: [{ actionName: "write_release_ticket", description: "请确认发布范围" }],
      },
    },
  ]);
  assert.deepEqual(requests, [
    { name: "write_release_ticket", args: { courseId: "CRS-103" }, description: "请确认发布范围" },
  ]);
});

test("extractApprovalRequests：解析单工具审批形态", () => {
  const requests = extractApprovalRequests([
    { value: { name: "send_course_email", args: { to: "a@b.com" }, description: "确认收件人" } },
  ]);
  assert.deepEqual(requests, [
    { name: "send_course_email", args: { to: "a@b.com" }, description: "确认收件人" },
  ]);
});

test("parseArgs：解析标志与任务文本", () => {
  const options = parseArgs(["--auto-approve", "分析", "订单", "--thread", "t-1"]);
  assert.equal(options.autoApprove, true);
  assert.equal(options.threadId, "t-1");
  assert.equal(options.task, "分析 订单");
});

test("parseArgs：--model 覆盖模型且不混入任务文本", () => {
  const options = parseArgs(["--model", "gpt-4.1-mini", "写", "讲义"]);
  assert.equal(options.model, "gpt-4.1-mini");
  assert.equal(options.task, "写 讲义");
});

test("collectArtifacts：只收集运行期间新增或修改的文件", () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  const old = path.join(root, "workspace", "old.md");
  fs.writeFileSync(old, "旧文件", "utf8");
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(old, oldTime, oldTime);

  const since = Date.now();
  fs.writeFileSync(path.join(root, "workspace", "new.md"), "新文件", "utf8");

  const artifacts = collectArtifacts(paths, since - 1000);
  const names = artifacts.map((artifact) => artifact.path);
  assert.ok(names.includes("workspace/new.md"));
  assert.ok(!names.includes("workspace/old.md"));
});

test("审批流：批准后敏感工具真正执行并留下工单与摘要", async () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  const model = fakeModel()
    .respondWithTools([
      {
        name: "write_release_ticket",
        args: { courseId: "CRS-103", version: "1.0.0", channel: "internal" },
      },
    ])
    .respond(new AIMessage("发布工单已创建，等待复核。"));

  const runtime = createCourseOpsRuntime({
    paths,
    model,
    interruptOn: COURSEOPS_INTERRUPTS,
    modelSettings: { model: "fake-model", temperature: 0 },
  });

  const result = await runCourseOpsTask({
    task: "为 CRS-103 创建发布工单",
    runtime,
    onApproval: async () => ({ type: "approve" }),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.approvals.length, 1);
  assert.equal(result.approvals[0]?.tool, "write_release_ticket");
  assert.equal(result.approvals[0]?.decision, "approve");

  const tickets = readDirSafe(path.join(root, "workspace", "releases"));
  assert.equal(tickets.length, 1, "批准后应生成一张工单");

  assert.ok(fs.existsSync(result.summaryPaths.markdown));
  assert.ok(fs.existsSync(result.summaryPaths.json));
  const summary = JSON.parse(fs.readFileSync(result.summaryPaths.json, "utf8")) as {
    approvals: unknown[];
    status: string;
  };
  assert.equal(summary.status, "completed");
  assert.equal(summary.approvals.length, 1);
});

test("审批流：拒绝后工具不执行，并记录拒绝原因", async () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  const model = fakeModel()
    .respondWithTools([
      {
        name: "send_course_email",
        args: { to: "learner@example.com", subject: "上线通知", body: "课程已上线" },
      },
    ])
    .respond(new AIMessage("邮件发送已被拒绝，我会改为提交内部审核。"));

  const runtime = createCourseOpsRuntime({
    paths,
    model,
    modelSettings: { model: "fake-model", temperature: 0 },
  });

  const result = await runCourseOpsTask({
    task: "给学员发上线通知",
    runtime,
    onApproval: async () => ({ type: "reject", message: "收件人范围未确认" }),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.approvals[0]?.decision, "reject");
  assert.equal(result.approvals[0]?.message, "收件人范围未确认");
  assert.deepEqual(readDirSafe(path.join(root, "workspace", "outbox")), []);
});

test("审批流：没有审批回调时默认拒绝敏感动作", async () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  const model = fakeModel()
    .respondWithTools([
      {
        name: "write_release_ticket",
        args: { courseId: "CRS-101", version: "2.0.0", channel: "public" },
      },
    ])
    .respond(new AIMessage("未获批准，已停止发布。"));

  const runtime = createCourseOpsRuntime({
    paths,
    model,
    interruptOn: COURSEOPS_INTERRUPTS,
    modelSettings: { model: "fake-model", temperature: 0 },
  });

  const result = await runCourseOpsTask({ task: "发布 CRS-101", runtime });

  assert.equal(result.status, "completed");
  assert.equal(result.approvals[0]?.decision, "reject");
  assert.deepEqual(readDirSafe(path.join(root, "workspace", "releases")), []);
});
