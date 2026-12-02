import { createDeepAgent, type AnyBackendProtocol } from "deepagents";
import { todoListMiddleware, type InterruptOnConfig } from "langchain";
import type { BaseLanguageModel } from "@langchain/core/language_models/base";
import { ChatOpenAI } from "@langchain/openai";
import {
  InMemoryStore,
  MemorySaver,
  type BaseCheckpointSaver,
  type BaseStore,
} from "@langchain/langgraph";
import { assertModelConfigured, readModelSettings, resolvePaths, type CourseOpsPaths, type ModelSettings } from "./config.js";
import { COURSEOPS_PERMISSIONS, createCourseOpsBackend } from "./backend.js";
import { COURSEOPS_SYSTEM_PROMPT } from "./prompts.js";
import { createCourseOpsSubagents } from "./subagents.js";
import { createCourseOpsTools } from "./tools/index.js";

/**
 * 敏感工具的人工审批配置。
 *
 * 这里只声明「哪些工具要拦、允许哪些决定」，真正的挂起与恢复由
 * deepagents 的 HITL 中间件完成，工具内部不写任何审批分支。
 */
export const COURSEOPS_INTERRUPTS: Record<string, boolean | InterruptOnConfig> = {
  write_release_ticket: {
    allowedDecisions: ["approve", "reject"],
    description: "创建课程发布工单会把课程推入发布流程，请确认课程 ID、版本号与发布渠道。",
  },
  send_course_email: {
    allowedDecisions: ["approve", "reject"],
    description: "发送课程邮件会真实触达收件人，请确认收件人、标题与正文内容。",
  },
};

/**
 * 按配置生成实际生效的审批规则。
 *
 * 发布工单只写本地文件，默认免审批；设置 `COURSEOPS_REQUIRE_TICKET_APPROVAL=true`
 * 可恢复审批。邮件属于对外触达，始终需要审批。
 */
export function resolveInterrupts(
  env: NodeJS.ProcessEnv = process.env
): Record<string, boolean | InterruptOnConfig> {
  const requireTicketApproval = env.COURSEOPS_REQUIRE_TICKET_APPROVAL?.trim().toLowerCase() === "true";
  const resolved = { ...COURSEOPS_INTERRUPTS };
  if (!requireTicketApproval) delete resolved.write_release_ticket;
  return resolved;
}

export interface CourseOpsRuntimeOptions {
  paths?: CourseOpsPaths;
  store?: BaseStore;
  checkpointer?: BaseCheckpointSaver;
  /** 绕过环境变量直接注入模型（测试用） */
  model?: BaseLanguageModel;
  modelSettings?: ModelSettings;
  /** 覆盖审批规则（测试用）；默认由 resolveInterrupts() 按环境变量决定 */
  interruptOn?: Record<string, boolean | InterruptOnConfig>;
}

export interface CourseOpsRuntime {
  graph: ReturnType<typeof createDeepAgent>;
  backend: AnyBackendProtocol;
  store: BaseStore;
  checkpointer: BaseCheckpointSaver;
  paths: CourseOpsPaths;
  model: BaseLanguageModel;
  settings: ModelSettings;
}

export function createChatModel(settings: ModelSettings = readModelSettings()): ChatOpenAI {
  assertModelConfigured(settings);
  return new ChatOpenAI({
    model: settings.model,
    temperature: settings.temperature,
    apiKey: settings.apiKey,
    configuration: settings.baseURL ? { baseURL: settings.baseURL } : undefined,
  });
}

/**
 * 组装 CourseOps 主代理及其运行时依赖。
 *
 * 显式构建 backend / store / checkpointer 并在外部持有引用，
 * 这样 runner 可以在运行前后复用同一套存储（尤其是长期记忆）。
 */
export function createCourseOpsRuntime(options: CourseOpsRuntimeOptions = {}): CourseOpsRuntime {
  const paths = options.paths ?? resolvePaths();
  const settings = options.modelSettings ?? readModelSettings();
  const store = options.store ?? new InMemoryStore();
  const checkpointer = options.checkpointer ?? new MemorySaver();
  const model = options.model ?? createChatModel(settings);

  const backend = createCourseOpsBackend(paths, { store });
  const tools = createCourseOpsTools(paths);

  const graph = createDeepAgent({
    name: "courseops",
    model,
    systemPrompt: COURSEOPS_SYSTEM_PROMPT,
    tools: tools.all,
    subagents: createCourseOpsSubagents({
      knowledge: tools.knowledge,
      metrics: tools.metrics,
    }),
    skills: ["/skills/"],
    memory: ["/memories/AGENTS.md"],
    backend,
    store,
    checkpointer,
    // 规划能力：deepagents 默认不启用 write_todos，需显式接入
    middleware: [todoListMiddleware()],
    interruptOn: options.interruptOn ?? resolveInterrupts(),
    permissions: COURSEOPS_PERMISSIONS,
  });

  return { graph, backend, store, checkpointer, paths, model, settings };
}
