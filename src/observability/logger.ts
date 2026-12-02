import fs from "node:fs";
import path from "node:path";

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  runId: string;
  level: LogLevel;
  event: string;
  data: Record<string, unknown>;
}

export interface RunRecordSink {
  log(event: string, data?: Record<string, unknown>, level?: LogLevel): void;
}

/**
 * 单次运行的结构化日志。
 *
 * 每一行都是一个 JSON 对象，按事件顺序追加到 `logs/<runId>.jsonl`，
 * 既方便人肉排查，也方便后续用 jq / BI 工具做统计。
 */
export class RunLogger implements RunRecordSink {
  readonly runId: string;
  readonly filePath: string;
  readonly startedAt = Date.now();
  readonly entries: LogEntry[] = [];

  constructor(logDir: string, runId: string) {
    this.runId = runId;
    fs.mkdirSync(logDir, { recursive: true });
    this.filePath = path.join(logDir, `${runId}.jsonl`);
    fs.writeFileSync(this.filePath, "", "utf8");
  }

  log(event: string, data: Record<string, unknown> = {}, level: LogLevel = "info"): void {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      runId: this.runId,
      level,
      event,
      data,
    };
    this.entries.push(entry);
    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
  }

  toolCall(tool: string, args: Record<string, unknown>): void {
    this.log("tool.call", { tool, args });
  }

  toolResult(tool: string, ok: boolean, extra: Record<string, unknown> = {}): void {
    this.log("tool.result", { tool, ok, ...extra }, ok ? "info" : "error");
  }

  approval(tool: string, decision: string, extra: Record<string, unknown> = {}): void {
    this.log("approval.decision", { tool, decision, ...extra });
  }

  countsByEvent(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const entry of this.entries) {
      counts[entry.event] = (counts[entry.event] ?? 0) + 1;
    }
    return counts;
  }
}

let activeSink: RunRecordSink | null = null;

/** 绑定当前运行使用的日志接收器，由 runner 在每次任务开始时调用。 */
export function setActiveLogger(sink: RunRecordSink | null): void {
  activeSink = sink;
}

export function getActiveLogger(): RunRecordSink | null {
  return activeSink;
}

/**
 * 工具层写日志的统一入口。
 *
 * 工具未必总在 agent 运行期内被调用（单元测试会直接调），此时退化为
 * 空操作，不去污染调用方的输出。
 */
export function logEvent(event: string, data: Record<string, unknown> = {}): void {
  activeSink?.log(event, data);
}
