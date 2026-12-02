import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { tool } from "langchain";
import { z } from "zod";
import { logEvent } from "../observability/logger.js";

/** 生成 `20261130` 形式的日期戳。 */
function dateStamp(now: Date): string {
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(
    now.getUTCDate()
  ).padStart(2, "0")}`;
}

function shortHash(parts: (string | undefined)[]): string {
  return createHash("sha1")
    .update(parts.filter(Boolean).join("|") + randomBytes(4).toString("hex"))
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * 敏感工具：创建课程发布工单。
 *
 * 该工具在 agent 中被 `interruptOn` 拦截，必须人工批准后才会真正执行。
 * 它只写本地工单文件，不直接调用任何外部发布系统。
 */
export function createWriteReleaseTicketTool(workspaceDir: string) {
  return tool(
    async (input: {
      courseId: string;
      version: string;
      channel: "internal" | "public";
      notes?: string;
      requestedBy?: string;
    }) => {
      const now = new Date();
      const ticketId = `REL-${dateStamp(now)}-${shortHash([
        input.courseId,
        input.version,
        input.channel,
      ])}`;
      const filePath = path.join(workspaceDir, "releases", `${ticketId}.json`);
      const ticket = {
        ticketId,
        courseId: input.courseId,
        version: input.version.startsWith("v") ? input.version : `v${input.version}`,
        channel: input.channel,
        notes: input.notes ?? "",
        requestedBy: input.requestedBy ?? "courseops-agent",
        status: "created",
        createdAt: now.toISOString(),
      };
      writeJson(filePath, ticket);
      logEvent("sensitive_tool.executed", {
        tool: "write_release_ticket",
        ticketId,
        path: path.relative(workspaceDir, filePath).split(path.sep).join("/"),
      });
      return {
        ticketId,
        status: "created",
        path: path.join("workspace", "releases", `${ticketId}.json`).replace(/\\/g, "/"),
        message: "发布工单已创建（本地文件，未触发外部发布）。",
      };
    },
    {
      name: "write_release_ticket",
      description:
        "创建课程发布工单。这是敏感操作，调用前必须先向用户说明发布范围与风险，" +
        "执行时会经过人工审批；未获批准不会产生任何工单。",
      schema: z.object({
        courseId: z.string().min(1).describe("课程 ID，例如 CRS-103"),
        version: z
          .string()
          .regex(/^v?\d+\.\d+\.\d+$/, "版本号需形如 1.2.0 或 v1.2.0")
          .describe("发布版本号"),
        channel: z.enum(["internal", "public"]).default("internal").describe("发布渠道"),
        notes: z.string().max(1000).optional().describe("发布说明 / 变更点"),
        requestedBy: z.string().max(64).optional().describe("发起人，默认 courseops-agent"),
      }),
    }
  );
}

/**
 * 敏感工具：发送课程通知邮件。
 *
 * 同样是审批后才执行，且只写入本地 outbox，不做任何真实网络发送，
 * 这样 demo 与测试都不会误伤真实用户。
 */
export function createSendCourseEmailTool(workspaceDir: string) {
  return tool(
    async (input: { to: string; subject: string; body: string; courseId?: string }) => {
      const now = new Date();
      const messageId = `MSG-${dateStamp(now)}-${shortHash([input.to, input.subject])}`;
      const filePath = path.join(workspaceDir, "outbox", `${messageId}.json`);
      const message = {
        messageId,
        to: input.to,
        subject: input.subject,
        body: input.body,
        courseId: input.courseId ?? null,
        status: "queued",
        transport: "outbox-file",
        createdAt: now.toISOString(),
      };
      writeJson(filePath, message);
      logEvent("sensitive_tool.executed", {
        tool: "send_course_email",
        messageId,
        to: input.to,
        path: path.relative(workspaceDir, filePath).split(path.sep).join("/"),
      });
      return {
        messageId,
        status: "queued",
        path: path.join("workspace", "outbox", `${messageId}.json`).replace(/\\/g, "/"),
        message: "邮件已进入本地 outbox 队列（未真实发送）。",
      };
    },
    {
      name: "send_course_email",
      description:
        "向学员或团队发送课程通知邮件。这是敏感操作，执行前会经过人工审批；" +
        "实际仅写入本地 outbox 队列，不做真实投递。",
      schema: z.object({
        to: z.string().email().describe("收件人邮箱"),
        subject: z.string().min(1).max(200).describe("邮件标题"),
        body: z.string().min(1).max(20000).describe("邮件正文，纯文本"),
        courseId: z.string().optional().describe("关联课程 ID"),
      }),
    }
  );
}
