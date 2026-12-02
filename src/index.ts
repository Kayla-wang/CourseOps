#!/usr/bin/env node
import "dotenv/config";
import process from "node:process";
import readline from "node:readline/promises";
import { createCourseOpsRuntime } from "./agent.js";
import { readModelSettings, resolvePaths } from "./config.js";
import type { ApprovalDecision, ApprovalRequest } from "./runner.js";
import { runCourseOpsTask } from "./runner.js";

export interface CliOptions {
  task: string;
  autoApprove: boolean;
  rejectAll: boolean;
  threadId?: string;
  model?: string;
  help: boolean;
}

const USAGE = `CourseOps · 课程研发运营智能体

用法:
  courseops [选项] "<任务描述>"

选项:
  --auto-approve     自动批准所有敏感动作（演示用，慎用）
  --reject-all       拒绝所有敏感动作
  --thread <id>      指定运行线程 ID，便于复用同一段对话状态
  --model <name>     覆盖 COURSEOPS_MODEL
  -h, --help         显示帮助

示例:
  courseops "为 CRS-103 AIGC 应用开发课程做上线前评审，并准备发布工单"
  courseops --auto-approve "分析近 30 天订单指标，找出退款率异常课程"
`;

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    task: "",
    autoApprove: false,
    rejectAll: false,
    help: false,
  };
  const words: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--auto-approve":
        options.autoApprove = true;
        break;
      case "--reject-all":
        options.rejectAll = true;
        break;
      case "--thread": {
        const value = argv[i + 1];
        if (value) {
          options.threadId = value;
          i += 1;
        }
        break;
      }
      case "--model": {
        const value = argv[i + 1];
        if (value) {
          options.model = value;
          i += 1;
        }
        break;
      }
      default:
        words.push(arg);
    }
  }

  options.task = words.join(" ").trim();
  return options;
}

async function askApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
  console.log(`\n⚠️  敏感动作待审批：${request.name}`);
  if (request.description) console.log(`   ${request.description}`);
  console.log(`   参数：${JSON.stringify(request.args, null, 2).replace(/\n/g, "\n   ")}`);

  if (!process.stdin.isTTY) {
    console.log("   ↳ 非交互环境，默认拒绝。");
    return { type: "reject", message: "非交互环境下未获得人工批准" };
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question("   批准执行？(y/N) ")).trim().toLowerCase();
    if (answer === "y" || answer === "yes") {
      console.log("   ↳ 已批准。");
      return { type: "approve" };
    }
    const reason = (await rl.question("   拒绝原因（可留空）：")).trim();
    console.log("   ↳ 已拒绝。");
    return { type: "reject", message: reason || "人工拒绝" };
  } finally {
    rl.close();
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const options = parseArgs(argv);
  if (options.help || !options.task) {
    console.log(USAGE);
    return options.help ? 0 : 1;
  }

  const settings = readModelSettings();
  if (options.model) settings.model = options.model;

  const runtime = createCourseOpsRuntime({ modelSettings: settings, paths: resolvePaths() });
  console.log(`🧭 CourseOps 启动｜模型 ${settings.model}`);
  console.log(`📝 任务：${options.task}\n`);

  const result = await runCourseOpsTask({
    task: options.task,
    runtime,
    autoApprove: options.autoApprove,
    threadId: options.threadId,
    onApproval:
      options.rejectAll || options.autoApprove ? undefined : askApproval,
  });

  const icon = result.status === "completed" ? "✅" : "❌";
  console.log(`\n${icon} 运行${result.status === "completed" ? "完成" : "失败"}｜${result.runId}`);
  console.log(`\n${result.finalMessage || "（模型未返回文本回复）"}`);

  if (result.approvals.length > 0) {
    console.log("\n审批记录：");
    for (const record of result.approvals) {
      console.log(
        `  - ${record.tool}: ${record.decision === "approve" ? "批准" : "拒绝"}${
          record.message ? `（${record.message}）` : ""
        }`
      );
    }
  }

  if (result.artifacts.length > 0) {
    console.log("\n产物：");
    for (const artifact of result.artifacts) {
      console.log(`  - ${artifact.path}`);
    }
  }

  console.log(`\n摘要：${result.summaryPaths.markdown}`);
  console.log(`日志：${result.summary.logFile}`);

  return result.status === "completed" ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error("运行失败：", error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
