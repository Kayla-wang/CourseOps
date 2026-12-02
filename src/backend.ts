import fs from "node:fs";
import path from "node:path";
import {
  CompositeBackend,
  FilesystemBackend,
  StateBackend,
  StoreBackend,
  type AnyBackendProtocol,
  type FilesystemPermission,
} from "deepagents";
import type { BaseStore } from "@langchain/langgraph";
import type { CourseOpsPaths } from "./config.js";

export interface BackendContext {
  state?: unknown;
  store?: BaseStore;
}

/**
 * 课程运营的虚拟文件系统。
 *
 * 路由规则（与设计图中的存储层一一对应）：
 * - `/workspace/` → 磁盘 `workspace/`：课程产物、知识库、工单与 outbox
 * - `/memories/`  → LangGraph Store：跨线程/跨任务的长期运营规则
 * - `/skills/`    → 磁盘 `skills/`：技能资源，只读
 * - 其余路径      → StateBackend：随检查点保存的临时草稿
 */
export function createCourseOpsBackend(
  paths: CourseOpsPaths,
  context: BackendContext = {}
): AnyBackendProtocol {
  const workspace = new FilesystemBackend({
    rootDir: paths.workspace,
    virtualMode: true,
  });
  const skills = new FilesystemBackend({
    rootDir: paths.skills,
    virtualMode: true,
  });
  const memories = new StoreBackend({
    store: context.store,
    namespace: ["courseops", "memories"],
  });

  return new CompositeBackend(new StateBackend(), {
    "/workspace/": workspace,
    "/memories/": memories,
    "/skills/": skills,
  });
}

/**
 * 权限规则：规则按声明顺序匹配，先命中先生效。
 *
 * - 技能资源是只读参考，任何写入都拒绝，避免 agent「改题」而不是「答题」
 * - 工作区与长期记忆允许写入，前者存产物，后者存复盘沉淀
 * - 其余路径沿用默认放行（StateBackend 的临时状态）
 */
export const COURSEOPS_PERMISSIONS: FilesystemPermission[] = [
  { operations: ["write"], paths: ["/skills/**"], mode: "deny" },
  { operations: ["write"], paths: ["/skills"], mode: "deny" },
  { operations: ["write"], paths: ["/workspace/**", "/memories/**"], mode: "allow" },
];

/**
 * 首次运行时把 `memories/AGENTS.md` 模板写入长期记忆。
 *
 * 之后每次运行都保留 Store 中的版本，agent 自己在复盘时可以继续追加规则，
 * 这样跨任务的记忆是「累积」而不是「重置」。
 */
export async function seedLongTermMemory(
  backend: AnyBackendProtocol,
  paths: CourseOpsPaths
): Promise<"seeded" | "kept"> {
  const templatePath = path.join(paths.memories, "AGENTS.md");
  if (!fs.existsSync(templatePath)) {
    throw new Error(`memory_template_missing: ${templatePath}`);
  }
  const template = fs.readFileSync(templatePath, "utf8");

  try {
    const existing = await backend.read("/memories/AGENTS.md");
    // BackendProtocolV1 返回字符串，V2 返回 ReadResult，这里统一处理
    const existingError = typeof existing === "string" ? undefined : existing.error;
    const existingContent = typeof existing === "string" ? existing : existing.content;
    if (!existingError && typeof existingContent === "string" && existingContent.trim()) {
      return "kept";
    }
  } catch {
    // 文件尚不存在，继续写入初始化模板
  }

  const written = await backend.write("/memories/AGENTS.md", template);
  if (written.error) {
    throw new Error(`seed_memory_failed: ${written.error}`);
  }
  return "seeded";
}
