import fs from "node:fs";
import path from "node:path";

export interface ApprovalDecisionRecord {
  tool: string;
  args: Record<string, unknown>;
  decision: "approve" | "reject";
  message?: string;
  at: string;
}

export interface ArtifactRecord {
  /** 相对仓库根目录的 POSIX 路径 */
  path: string;
  size: number;
  modifiedAt: string;
}

export interface RunSummary {
  runId: string;
  task: string;
  status: "completed" | "failed";
  model: string;
  threadId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  finalMessage: string;
  error?: string;
  approvals: ApprovalDecisionRecord[];
  artifacts: ArtifactRecord[];
  eventCounts: Record<string, number>;
  logFile: string;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

/** 把一次运行的记录渲染成可读的 Markdown 摘要。 */
export function renderSummaryMarkdown(summary: RunSummary): string {
  const statusLabel = summary.status === "completed" ? "✅ 完成" : "❌ 失败";
  const lines: string[] = [
    `# CourseOps 运行摘要`,
    "",
    `- **运行 ID**：\`${summary.runId}\``,
    `- **任务**：${summary.task}`,
    `- **状态**：${statusLabel}`,
    `- **模型**：\`${summary.model}\``,
    `- **线程**：\`${summary.threadId}\``,
    `- **开始**：${formatTime(summary.startedAt)}`,
    `- **结束**：${formatTime(summary.finishedAt)}`,
    `- **耗时**：${(summary.durationMs / 1000).toFixed(1)} s`,
    `- **日志**：\`${summary.logFile}\``,
    "",
    "## 审批记录",
    "",
  ];

  if (summary.approvals.length === 0) {
    lines.push("_本次运行没有触发人工审批。_");
  } else {
    lines.push("| 工具 | 决定 | 说明 | 时间 |", "| --- | --- | --- | --- |");
    for (const record of summary.approvals) {
      const argsText = Object.entries(record.args)
        .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
        .join(", ");
      const note = record.message ?? argsText;
      lines.push(
        `| \`${record.tool}\` | ${record.decision === "approve" ? "批准" : "拒绝"} | ${note.replace(/\|/g, "\\|")} | ${formatTime(
          record.at
        )} |`
      );
    }
  }

  lines.push("", "## 产物", "");
  if (summary.artifacts.length === 0) {
    lines.push("_本次运行没有新增或修改工作区文件。_");
  } else {
    lines.push("| 文件 | 大小 | 修改时间 |", "| --- | --- | --- |");
    for (const artifact of summary.artifacts) {
      lines.push(
        `| \`${artifact.path}\` | ${formatBytes(artifact.size)} | ${formatTime(artifact.modifiedAt)} |`
      );
    }
  }

  lines.push("", "## 最终回复", "", summary.finalMessage.trim() || "_（无文本回复）_", "");

  if (summary.error) {
    lines.push("## 错误", "", "```", summary.error, "```", "");
  }

  const events = Object.entries(summary.eventCounts).sort(([a], [b]) => a.localeCompare(b));
  lines.push("## 事件统计", "");
  if (events.length === 0) {
    lines.push("_无事件记录。_");
  } else {
    for (const [event, count] of events) {
      lines.push(`- \`${event}\`：${count}`);
    }
  }
  lines.push("");

  return lines.join("\n");
}

export interface SummaryPaths {
  markdown: string;
  json: string;
}

/**
 * 把摘要落盘到 `workspace/runs/<runId>/`。
 *
 * 用运行 ID 分目录，历史运行不会互相覆盖，便于复盘对比。
 */
export function writeRunSummary(runDir: string, summary: RunSummary): SummaryPaths {
  fs.mkdirSync(runDir, { recursive: true });
  const markdown = path.join(runDir, "SUMMARY.md");
  const json = path.join(runDir, "summary.json");
  fs.writeFileSync(markdown, renderSummaryMarkdown(summary), "utf8");
  fs.writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return { markdown, json };
}
