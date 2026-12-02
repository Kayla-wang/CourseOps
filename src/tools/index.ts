import type { CourseOpsPaths } from "../config.js";
import { createSearchKnowledgeBaseTool } from "./knowledge.js";
import { createGetOrderMetricsTool } from "./metrics.js";
import { createSendCourseEmailTool, createWriteReleaseTicketTool } from "./sensitive.js";

export * from "./knowledge.js";
export * from "./metrics.js";
export * from "./sensitive.js";

/**
 * 组装全部业务工具。
 *
 * 业务工具（只读）与敏感工具（需审批）放在同一个列表里交给 agent，
 * 区别只体现在 `createDeepAgent` 的 `interruptOn` 配置上：
 * 工具本身不判断审批，审批由运行时中间件强制执行，权限边界更清晰。
 */
export function createCourseOpsTools(paths: CourseOpsPaths) {
  const knowledge = createSearchKnowledgeBaseTool(paths.knowledge);
  const metrics = createGetOrderMetricsTool(paths.ordersFile);
  const releaseTicket = createWriteReleaseTicketTool(paths.workspace);
  const email = createSendCourseEmailTool(paths.workspace);

  return {
    knowledge,
    metrics,
    releaseTicket,
    email,
    all: [knowledge, metrics, releaseTicket, email],
  };
}

export type CourseOpsTools = ReturnType<typeof createCourseOpsTools>;
