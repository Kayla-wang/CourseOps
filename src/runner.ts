import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { BaseMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { createCourseOpsRuntime, type CourseOpsRuntime } from "./agent.js";
import { resolvePaths, type CourseOpsPaths } from "./config.js";
import { seedLongTermMemory } from "./backend.js";
import { RunLogger, setActiveLogger } from "./observability/logger.js";
import {
  writeRunSummary,
  type ApprovalDecisionRecord,
  type ArtifactRecord,
  type RunSummary,
} from "./observability/summary.js";

export interface ApprovalRequest {
  name: string;
  args: Record<string, unknown>;
  description: string;
}

export type ApprovalDecision =
  | { type: "approve" }
  | { type: "reject"; message: string };

export type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export interface RunCourseOpsOptions {
  task: string;
  runtime?: CourseOpsRuntime;
  paths?: CourseOpsPaths;
  /** 自动批准全部敏感动作（演示 / CI 使用，默认关闭） */
  autoApprove?: boolean;
  /** 自定义审批回调，优先级高于 autoApprove */
  onApproval?: ApprovalHandler;
  threadId?: string;
  /** 最多允许多少轮审批挂起，防止死循环 */
  maxApprovalRounds?: number;
}

export interface RunCourseOpsResult {
  runId: string;
  threadId: string;
  status: "completed" | "failed";
  finalMessage: string;
  approvals: ApprovalDecisionRecord[];
  artifacts: ArtifactRecord[];
  summary: RunSummary;
  summaryPaths: { markdown: string; json: string };
}

function timestampStamp(date: Date): string {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(
    date.getUTCDate()
  ).padStart(2, "0")}-${String(date.getUTCHours()).padStart(2, "0")}${String(
    date.getUTCMinutes()
  ).padStart(2, "0")}${String(date.getUTCSeconds()).padStart(2, "0")}`;
}

export function makeRunId(now: Date = new Date()): string {
  return `run-${timestampStamp(now)}-${randomBytes(3).toString("hex")}`;
}

/** 从 interrupt 负载里取出待审批的动作，兼容 HITLRequest 与单工具审批两种形态。 */
export function extractApprovalRequests(interrupts: readonly unknown[]): ApprovalRequest[] {
  const requests: ApprovalRequest[] = [];
  for (const interrupt of interrupts) {
    const value = (interrupt as { value?: unknown })?.value ?? interrupt;
    const payload = value as {
      actionRequests?: Array<{ name?: string; args?: Record<string, unknown>; description?: string }>;
      reviewConfigs?: Array<{ actionName?: string; description?: string }>;
      name?: string;
      args?: Record<string, unknown>;
      description?: string;
    };

    if (Array.isArray(payload?.actionRequests)) {
      const descriptions = new Map(
        (payload.reviewConfigs ?? []).map((config) => [config.actionName ?? "", config.description ?? ""])
      );
      for (const action of payload.actionRequests) {
        const name = action.name ?? "unknown";
        requests.push({
          name,
          args: action.args ?? {},
          description: action.description ?? descriptions.get(name) ?? "",
        });
      }
      continue;
    }

    if (payload?.name) {
      requests.push({
        name: payload.name,
        args: payload.args ?? {},
        description: payload.description ?? "",
      });
      continue;
    }

    requests.push({ name: "unknown", args: {}, description: "需要人工确认的敏感动作" });
  }
  return requests;
}

async function decide(
  request: ApprovalRequest,
  options: RunCourseOpsOptions
): Promise<ApprovalDecision> {
  if (options.onApproval) return options.onApproval(request);
  if (options.autoApprove) return { type: "approve" };
  // 默认拒绝：没有审批入口时，敏感动作一律不执行
  return {
    type: "reject",
    message: "当前运行没有配置审批回调，敏感动作默认拒绝。请使用 --auto-approve 或接入审批流程。",
  };
}

export function messageText(message: BaseMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        const typed = block as { type?: string; text?: string };
        return typed.type === "text" ? (typed.text ?? "") : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function lastAssistantMessage(state: Record<string, unknown>): string {
  const messages = (state.messages as BaseMessage[] | undefined) ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.getType() === "ai") {
      const text = messageText(message).trim();
      if (text) return text;
    }
  }
  return "";
}

const SKIP_DIRS = new Set(["knowledge", "runs", "node_modules", ".git"]);

function walkArtifacts(dir: string, base: string, sinceMs: number, out: ArtifactRecord[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkArtifacts(full, base, sinceMs, out);
      continue;
    }
    const stat = fs.statSync(full);
    if (stat.mtimeMs < sinceMs) continue;
    out.push({
      path: path.relative(base, full).split(path.sep).join("/"),
      size: stat.size,
      modifiedAt: new Date(stat.mtimeMs).toISOString(),
    });
  }
}

/** 收集本次运行期间新增或修改的工作区文件。 */
export function collectArtifacts(paths: CourseOpsPaths, sinceMs: number): ArtifactRecord[] {
  const out: ArtifactRecord[] = [];
  walkArtifacts(paths.workspace, paths.root, sinceMs, out);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 执行一次完整的 CourseOps 任务。
 *
 * 流程：写长期记忆 → 调用图 → 遇到敏感动作时挂起并询问审批 → 恢复执行，
 * 直到图跑完；最后把执行摘要与产物清单落盘。
 */
export async function runCourseOpsTask(options: RunCourseOpsOptions): Promise<RunCourseOpsResult> {
  const runtime = options.runtime ?? createCourseOpsRuntime({ paths: options.paths });
  const paths = runtime.paths ?? resolvePaths();
  const runId = makeRunId();
  const threadId = options.threadId ?? runId;
  const logger = new RunLogger(paths.logs, runId);
  const startedAtDate = new Date();
  const startedAt = startedAtDate.toISOString();
  const approvals: ApprovalDecisionRecord[] = [];

  let status: "completed" | "failed" = "completed";
  let errorMessage: string | undefined;
  let finalMessage = "";
  let state: Record<string, unknown> = {};

  setActiveLogger(logger);
  try {
    logger.log("run.start", { task: options.task, model: runtime.settings.model, threadId });

    const seedResult = await seedLongTermMemory(runtime.backend, paths);
    logger.log("memory.seed", { result: seedResult });

    const config = { configurable: { thread_id: threadId }, recursionLimit: 200 };
    const maxRounds = options.maxApprovalRounds ?? 12;
    let input: unknown = {
      messages: [{ role: "user", content: options.task }],
    };

    for (let round = 0; round <= maxRounds; round += 1) {
      const result = (await runtime.graph.invoke(input as never, config)) as Record<string, unknown>;
      state = result;
      const interrupts = (result.__interrupt__ as unknown[] | undefined) ?? [];
      if (interrupts.length === 0) break;
      if (round === maxRounds) {
        throw new Error(`approval_rounds_exceeded: 连续 ${maxRounds} 轮审批仍未完成`);
      }

      const requests = extractApprovalRequests(interrupts);
      logger.log("approval.requested", { requests });

      const decisions: ApprovalDecision[] = [];
      for (const request of requests) {
        const decision = await decide(request, options);
        approvals.push({
          tool: request.name,
          args: request.args,
          decision: decision.type,
          message: decision.type === "reject" ? decision.message : undefined,
          at: new Date().toISOString(),
        });
        logger.approval(request.name, decision.type, { args: request.args });
        decisions.push(decision);
      }

      input = new Command({ resume: { decisions } });
    }

    finalMessage = lastAssistantMessage(state);
  } catch (error) {
    status = "failed";
    errorMessage = error instanceof Error ? error.message : String(error);
    logger.log("run.error", { message: errorMessage }, "error");
  } finally {
    setActiveLogger(null);
  }

  const finishedAt = new Date().toISOString();
  const artifacts = collectArtifacts(paths, startedAtDate.getTime());
  const summary: RunSummary = {
    runId,
    task: options.task,
    status,
    model: runtime.settings.model,
    threadId,
    startedAt,
    finishedAt,
    durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    finalMessage,
    error: errorMessage,
    approvals,
    artifacts,
    eventCounts: logger.countsByEvent(),
    logFile: path.relative(paths.root, logger.filePath).split(path.sep).join("/"),
  };

  const runDir = path.join(paths.workspace, "runs", runId);
  const summaryPaths = writeRunSummary(runDir, summary);
  logger.log("run.finish", { status, durationMs: summary.durationMs });

  return { runId, threadId, status, finalMessage, approvals, artifacts, summary, summaryPaths };
}
