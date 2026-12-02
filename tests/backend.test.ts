import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryStore } from "@langchain/langgraph";
import {
  COURSEOPS_PERMISSIONS,
  createCourseOpsBackend,
  seedLongTermMemory,
} from "../src/backend.js";
import { resolvePaths } from "../src/config.js";

function makeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "courseops-backend-"));
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  fs.mkdirSync(path.join(root, "skills"), { recursive: true });
  fs.mkdirSync(path.join(root, "memories"), { recursive: true });
  return root;
}

/** read() 在不同协议版本下可能返回字符串或 ReadResult，统一取出文本。 */
function readText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return (value as { content?: string | Uint8Array }).content as string | undefined;
}

test("路由：/workspace/ 写入落到磁盘 workspace 目录", async () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  const backend = createCourseOpsBackend(paths, { store: new InMemoryStore() });

  const result = await backend.write("/workspace/courses/CRS-103/brief.md", "# 讲义");
  assert.equal(result.error, undefined);
  assert.ok(fs.existsSync(path.join(root, "workspace", "courses", "CRS-103", "brief.md")));

  const read = await backend.read("/workspace/courses/CRS-103/brief.md");
  assert.equal(readText(read), "# 讲义");
});

test("路由：/skills/ 读取来自磁盘技能目录", async () => {
  const root = makeTempRoot();
  fs.mkdirSync(path.join(root, "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "demo", "SKILL.md"), "# 技能", "utf8");
  const backend = createCourseOpsBackend(resolvePaths(root), { store: new InMemoryStore() });

  const read = await backend.read("/skills/demo/SKILL.md");
  assert.equal(readText(read), "# 技能");
});

test("路由：/memories/ 走 Store，跨 backend 实例仍可读", async () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  const store = new InMemoryStore();

  const first = createCourseOpsBackend(paths, { store });
  const write = await first.write("/memories/AGENTS.md", "# 长期规则");
  assert.equal(write.error, undefined);

  const second = createCourseOpsBackend(paths, { store });
  const read = await second.read("/memories/AGENTS.md");
  assert.equal(readText(read), "# 长期规则");
});

test("路由：未匹配前缀走 StateBackend，不写入磁盘", async () => {
  const root = makeTempRoot();
  const backend = createCourseOpsBackend(resolvePaths(root), { store: new InMemoryStore() });
  const routePrefixes = (backend as unknown as { routePrefixes: string[] }).routePrefixes;
  assert.deepEqual([...routePrefixes].sort(), ["/memories/", "/skills/", "/workspace/"]);
  assert.equal(fs.readdirSync(path.join(root, "workspace")).length, 0);
});

test("权限：技能目录禁止写入，工作区与记忆允许写入", () => {
  const denySkills = COURSEOPS_PERMISSIONS.filter((rule) => rule.mode === "deny");
  assert.ok(denySkills.length >= 1);
  assert.ok(denySkills.every((rule) => rule.paths.every((p) => p.startsWith("/skills"))));

  const allow = COURSEOPS_PERMISSIONS.filter((rule) => (rule.mode ?? "allow") === "allow");
  const paths = allow.flatMap((rule) => rule.paths);
  assert.ok(paths.includes("/workspace/**"));
  assert.ok(paths.includes("/memories/**"));
});

test("长期记忆：首次运行写入模板，之后保留已有内容", async () => {
  const root = makeTempRoot();
  const paths = resolvePaths(root);
  fs.writeFileSync(path.join(paths.memories, "AGENTS.md"), "# 初始规则", "utf8");
  const store = new InMemoryStore();
  const backend = createCourseOpsBackend(paths, { store });

  assert.equal(await seedLongTermMemory(backend, paths), "seeded");
  const seeded = await backend.read("/memories/AGENTS.md");
  assert.equal(readText(seeded), "# 初始规则");

  // agent 在复盘时追加了新规则
  await backend.write("/memories/AGENTS.md", "# 初始规则\n- 新增复盘结论");
  const fresh = createCourseOpsBackend(paths, { store });
  assert.equal(await seedLongTermMemory(fresh, paths), "kept");
  const kept = await fresh.read("/memories/AGENTS.md");
  assert.ok(String(readText(kept)).includes("新增复盘结论"));
});
