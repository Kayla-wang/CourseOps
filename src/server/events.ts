/**
 * 前后端共享的对话事件协议。
 *
 * 本文件不能引入任何 Node 专属模块：前端通过 `import type` 复用这些类型。
 */

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ApprovalItem {
  name: string;
  args: Record<string, unknown>;
  description: string;
}

export interface DecisionDto {
  type: "approve" | "reject";
  message?: string;
}

export type ChatEvent =
  | { type: "user_message"; text: string }
  | { type: "assistant_message"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; callId: string; name: string; ok: boolean; content: string }
  | { type: "todos"; todos: TodoItem[] }
  | { type: "approval_request"; requestId: string; items: ApprovalItem[] }
  | { type: "approval_decision"; requestId: string; decisions: DecisionDto[] }
  | { type: "files_changed" }
  | { type: "turn_done"; durationMs: number; logFile: string }
  | { type: "error"; message: string };

/** 已落盘、带序号的事件；前端用 seq 做断线续传。 */
export interface StoredEvent {
  seq: number;
  ts: string;
  event: ChatEvent;
}

/** 仅实时广播、不落盘的 token 增量。 */
export interface DeltaEvent {
  text: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: string;
  running: boolean;
}

export interface SessionDetail extends SessionSummary {
  events: StoredEvent[];
}

export interface FileEntry {
  /** 相对 workspace 的 POSIX 路径，例如 `courses/CRS-103/brief.md` */
  path: string;
  size: number;
  modifiedAt: string;
}

export interface HealthInfo {
  ok: true;
  model: string;
  keyConfigured: boolean;
  requireTicketApproval: boolean;
}
