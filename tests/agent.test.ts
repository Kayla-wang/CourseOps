import { test } from "node:test";
import assert from "node:assert/strict";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { fakeModel } from "langchain";
import { COURSEOPS_INTERRUPTS, createCourseOpsRuntime, resolveInterrupts } from "../src/agent.js";
import { COURSEOPS_PERMISSIONS } from "../src/backend.js";
import { resolvePaths } from "../src/config.js";
import { createCourseOpsTools } from "../src/tools/index.js";

test("工具层：四个业务工具齐全，敏感工具与只读工具同名可辨", () => {
  const tools = createCourseOpsTools(resolvePaths());
  assert.deepEqual(
    tools.all.map((tool) => tool.name).sort(),
    ["get_order_metrics", "search_knowledge_base", "send_course_email", "write_release_ticket"]
  );
});

test("审批配置：覆盖两个敏感工具，只允许批准或拒绝", () => {
  assert.deepEqual(Object.keys(COURSEOPS_INTERRUPTS).sort(), [
    "send_course_email",
    "write_release_ticket",
  ]);
  for (const config of Object.values(COURSEOPS_INTERRUPTS)) {
    assert.equal(typeof config, "object");
    if (typeof config === "object") {
      assert.deepEqual([...config.allowedDecisions].sort(), ["approve", "reject"]);
    }
  }
});

test("权限规则：技能只读，工作区与记忆可写", () => {
  const deny = COURSEOPS_PERMISSIONS.filter((rule) => rule.mode === "deny");
  assert.ok(deny.length > 0);
  assert.ok(deny.every((rule) => rule.paths.every((p) => p.startsWith("/skills"))));
});

test("审批开关：默认只拦截邮件，发布工单免审批", () => {
  assert.deepEqual(Object.keys(resolveInterrupts({})), ["send_course_email"]);
});

test("审批开关：COURSEOPS_REQUIRE_TICKET_APPROVAL=true 恢复工单审批", () => {
  const resolved = resolveInterrupts({ COURSEOPS_REQUIRE_TICKET_APPROVAL: "true" });
  assert.deepEqual(Object.keys(resolved).sort(), ["send_course_email", "write_release_ticket"]);
});

test("规划能力：主代理确实暴露 write_todos 工具", async () => {
  const model = fakeModel().respondWithTools([{ name: "write_todos", args: { todos: [{ content: "第一步", status: "in_progress" }] } }]).respond(new AIMessage("计划已更新"));
  const runtime = createCourseOpsRuntime({
    paths: resolvePaths(),
    model,
    modelSettings: { model: "fake-model", temperature: 0 },
    checkpointer: new MemorySaver(),
  });
  const result = (await runtime.graph.invoke(
    { messages: [{ role: "user", content: "做个计划" }] } as never,
    { configurable: { thread_id: "todo-test" } } as never
  )) as { todos?: Array<{ content: string; status: string }> };
  assert.deepEqual(result.todos, [{ content: "第一步", status: "in_progress" }]);
});

test("运行时组装：主代理编译成功且可调用", () => {
  const runtime = createCourseOpsRuntime({
    paths: resolvePaths(),
    model: fakeModel(),
    modelSettings: { model: "fake-model", temperature: 0 },
  });
  assert.equal(typeof runtime.graph.invoke, "function");
  assert.equal(runtime.settings.model, "fake-model");
  assert.ok(runtime.store);
  assert.ok(runtime.checkpointer);
});
