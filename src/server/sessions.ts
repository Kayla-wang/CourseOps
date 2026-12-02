import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Command } from "@langchain/langgraph";
import type { BaseMessage } from "@langchain/core/messages";
import { createCourseOpsRuntime, type CourseOpsRuntime } from "../agent.js";
import { assertModelConfigured, readModelSettings, type CourseOpsPaths } from "../config.js";
import { seedLongTermMemory } from "../backend.js";
import { RunLogger, setActiveLogger } from "../observability/logger.js";
import { messageText } from "../runner.js";
import type {
  ApprovalItem,
  ChatEvent,
  DecisionDto,
  DeltaEvent,
  SessionDetail,
  SessionSummary,
  StoredEvent,
  TodoItem,
} from "./events.js";

const MAX_ARG_CHARS = 1500;
const MAX_RESULT_CHARS = 4000;
/** 与 runner.ts 一致：连续多轮审批仍未结束时强制中止，防止死循环 */
const MAX_APPROVAL_ROUNDS = 12;
const FILE_WRITING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_release_ticket",
  "send_course_email",
]);

type Listener = (message: { kind: "event"; stored: StoredEvent } | { kind: "delta"; delta: DeltaEvent }) => void;

interface SessionMeta {
  id: string;
  title: string;
  threadId: string;
  createdAt: string;
  updatedAt: string;
}

interface PendingApproval {
  requestId: string;
  itemCount: number;
  resolve: (decisions: DecisionDto[]) => void;
}

interface Session {
  meta: SessionMeta;
  events: StoredEvent[];
  listeners: Set<Listener>;
  running: boolean;
  pending: PendingApproval | null;
  abort: AbortController | null;
  /** 从磁盘恢复的会话，首轮需要把历史对话回灌给模型（内存检查点已丢失） */
  needsReplay: boolean;
}

function newId(prefix: string): string {
  return `${prefix}-${randomBytes(5).toString("hex")}`;
}

/** 截断过长的字符串参数，避免把整篇讲义塞进事件流与存档。 */
function clipArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && value.length > MAX_ARG_CHARS) {
      out[key] = `${value.slice(0, MAX_ARG_CHARS)}…（已截断，共 ${value.length} 字）`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（已截断，共 ${text.length} 字）` : text;
}

function toTodos(value: unknown): TodoItem[] | null {
  if (!Array.isArray(value)) return null;
  const todos: TodoItem[] = [];
  for (const raw of value) {
    const item = raw as { content?: unknown; status?: unknown };
    if (typeof item?.content !== "string") return null;
    const status =
      item.status === "completed" || item.status === "in_progress" ? item.status : "pending";
    todos.push({ content: item.content, status });
  }
  return todos;
}

/** LangGraph 会把并行节点的多个失败聚合成一条泛泛的消息，这里展开成可读的根因。 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const nested = (error as { errors?: unknown[] }).errors;
  if (Array.isArray(nested) && nested.length > 0) {
    const reasons = nested.map((item) => (item instanceof Error ? item.message : String(item)));
    return [...new Set(reasons)].join("；");
  }
  return error.message;
}

function looksLikeToolError(content: string): boolean {
  return /^error[:：\s]/i.test(content.trim()) || content.includes("Error invoking tool");
}

/**
 * 会话管理：驱动代理图、翻译成前端事件、等待审批、持久化。
 *
 * 一个会话对应一个 LangGraph thread，因此同一会话里的追问能看到之前的上下文。
 */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly dir: string;
  private runtime: CourseOpsRuntime | null = null;

  constructor(
    private readonly paths: CourseOpsPaths,
    private readonly runtimeFactory: () => CourseOpsRuntime = () => createCourseOpsRuntime({ paths: this.paths })
  ) {
    this.dir = path.join(paths.root, ".courseops", "sessions");
    fs.mkdirSync(this.dir, { recursive: true });
    this.loadFromDisk();
  }

  // ---------- 查询 ----------

  list(): SessionSummary[] {
    return [...this.sessions.values()]
      .map((session) => this.summary(session))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): SessionDetail | null {
    const session = this.sessions.get(id);
    return session ? { ...this.summary(session), events: session.events } : null;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  create(): SessionSummary {
    const now = new Date().toISOString();
    const id = newId("s");
    const session: Session = {
      meta: { id, title: "新对话", threadId: newId("t"), createdAt: now, updatedAt: now },
      events: [],
      listeners: new Set(),
      running: false,
      pending: null,
      abort: null,
      needsReplay: false,
    };
    this.sessions.set(id, session);
    this.saveMeta(session);
    return this.summary(session);
  }

  delete(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.running) return false;
    this.sessions.delete(id);
    fs.rmSync(this.metaFile(id), { force: true });
    fs.rmSync(this.eventsFile(id), { force: true });
    return true;
  }

  /** 订阅会话事件；返回取消订阅函数。 */
  subscribe(id: string, listener: Listener): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    session.listeners.add(listener);
    return () => session.listeners.delete(listener);
  }

  eventsAfter(id: string, afterSeq: number): StoredEvent[] {
    return this.sessions.get(id)?.events.filter((stored) => stored.seq > afterSeq) ?? [];
  }

  // ---------- 操作 ----------

  /** 提交用户消息并在后台开始一轮运行。 */
  send(id: string, text: string): { ok: true } | { ok: false; reason: string } {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, reason: "会话不存在" };
    if (session.running) return { ok: false, reason: "上一轮还在运行，请等待完成或先停止" };
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, reason: "消息不能为空" };

    session.running = true;
    if (session.meta.title === "新对话") {
      session.meta.title = trimmed.replace(/\s+/g, " ").slice(0, 30);
    }
    const replay = session.needsReplay ? this.historyMessages(session) : [];
    session.needsReplay = false;
    this.emit(session, { type: "user_message", text: trimmed });

    void this.runTurn(session, trimmed, replay);
    return { ok: true };
  }

  decide(id: string, requestId: string, decisions: DecisionDto[]): { ok: true } | { ok: false; reason: string } {
    const session = this.sessions.get(id);
    const pending = session?.pending;
    if (!session || !pending || pending.requestId !== requestId) {
      return { ok: false, reason: "没有待处理的审批，或审批已被处理" };
    }
    if (decisions.length !== pending.itemCount) {
      return { ok: false, reason: `需要 ${pending.itemCount} 个决定，实际收到 ${decisions.length} 个` };
    }
    session.pending = null;
    this.emit(session, { type: "approval_decision", requestId, decisions });
    pending.resolve(decisions);
    return { ok: true };
  }

  /** 停止当前运行；若正卡在审批上，一并按拒绝处理。 */
  cancel(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session?.running) return false;
    session.abort?.abort();
    if (session.pending) {
      const { itemCount, resolve } = session.pending;
      session.pending = null;
      resolve(Array.from({ length: itemCount }, () => ({ type: "reject" as const, message: "用户停止了本轮运行" })));
    }
    return true;
  }

  // ---------- 运行 ----------

  private getRuntime(): CourseOpsRuntime {
    if (!this.runtime) {
      assertModelConfigured(readModelSettings());
      this.runtime = this.runtimeFactory();
    }
    return this.runtime;
  }

  private async runTurn(
    session: Session,
    text: string,
    replay: Array<{ role: "user" | "assistant"; content: string }>
  ): Promise<void> {
    const startedAt = Date.now();
    const logger = new RunLogger(this.paths.logs, `${session.meta.id}-${startedAt}`);
    setActiveLogger(logger);
    session.abort = new AbortController();
    const seen = new Set<string>();

    try {
      const runtime = this.getRuntime();
      await seedLongTermMemory(runtime.backend, this.paths);
      logger.log("turn.start", { sessionId: session.meta.id, text });

      const config = {
        configurable: { thread_id: session.meta.threadId },
        recursionLimit: 200,
        signal: session.abort.signal,
        streamMode: ["updates", "messages"] as never,
      };
      let input: unknown = { messages: [...replay, { role: "user", content: text }] };

      for (let round = 0; round <= MAX_APPROVAL_ROUNDS; round += 1) {
        const interrupts = await this.consume(session, runtime, input, config, seen);
        if (interrupts.length === 0) break;
        if (round === MAX_APPROVAL_ROUNDS) {
          throw new Error(`连续 ${MAX_APPROVAL_ROUNDS} 轮审批仍未完成，已中止`);
        }

        const items = this.toApprovalItems(interrupts);
        const requestId = newId("ap");
        const decisions = await new Promise<DecisionDto[]>((resolve) => {
          session.pending = { requestId, itemCount: items.length, resolve };
          this.emit(session, { type: "approval_request", requestId, items });
        });
        for (const [index, decision] of decisions.entries()) {
          logger.approval(items[index]?.name ?? "unknown", decision.type, { requestId });
        }
        if (session.abort.signal.aborted) throw new Error("已停止");
        input = new Command({
          resume: {
            decisions: decisions.map((decision) =>
              decision.type === "approve"
                ? { type: "approve" }
                : { type: "reject", message: decision.message || "人工拒绝" }
            ),
          },
        });
      }
    } catch (error) {
      const aborted = session.abort?.signal.aborted;
      const message = aborted ? "已停止本轮运行" : describeError(error);
      logger.log("turn.error", { message }, "error");
      this.emit(session, { type: "error", message });
    } finally {
      setActiveLogger(null);
      session.pending = null;
      session.abort = null;
      session.running = false;
      this.emit(session, {
        type: "turn_done",
        durationMs: Date.now() - startedAt,
        logFile: path.relative(this.paths.root, logger.filePath).split(path.sep).join("/"),
      });
    }
  }

  /** 消费一段图流，翻译成前端事件；返回遇到的 interrupt（没有则为空）。 */
  private async consume(
    session: Session,
    runtime: CourseOpsRuntime,
    input: unknown,
    config: Record<string, unknown>,
    seen: Set<string>
  ): Promise<unknown[]> {
    const stream = (await runtime.graph.stream(input as never, config as never)) as AsyncIterable<
      [string, unknown]
    >;
    let interrupts: unknown[] = [];

    for await (const [mode, data] of stream) {
      if (mode === "messages") {
        const [message] = data as [BaseMessage];
        if (message?.getType?.() === "ai") {
          const delta = messageText(message);
          if (delta) this.broadcast(session, { kind: "delta", delta: { text: delta } });
        }
        continue;
      }
      if (mode !== "updates") continue;

      for (const [node, update] of Object.entries(data as Record<string, unknown>)) {
        if (node === "__interrupt__") {
          interrupts = update as unknown[];
          continue;
        }
        this.translateUpdate(session, update, seen);
      }
    }
    return interrupts;
  }

  private translateUpdate(session: Session, update: unknown, seen: Set<string>): void {
    const updates = Array.isArray(update) ? update : [update];
    for (const item of updates) {
      const record = item as { messages?: unknown; todos?: unknown } | null;
      if (!record) continue;

      const todos = toTodos(record.todos);
      if (todos) this.emit(session, { type: "todos", todos });

      const messages = Array.isArray(record.messages) ? (record.messages as BaseMessage[]) : [];
      for (const message of messages) {
        const id = (message as { id?: string }).id;
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        const kind = message.getType?.();
        if (kind === "ai") {
          const text = messageText(message).trim();
          if (text) this.emit(session, { type: "assistant_message", text });
          const calls = (message as { tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }> })
            .tool_calls;
          for (const call of calls ?? []) {
            this.emit(session, {
              type: "tool_call",
              callId: call.id ?? newId("c"),
              name: call.name,
              args: clipArgs(call.args ?? {}),
            });
          }
        } else if (kind === "tool") {
          const tool = message as unknown as { tool_call_id?: string; name?: string; status?: string };
          const content = messageText(message);
          const name = tool.name ?? "tool";
          const ok = tool.status !== "error" && !looksLikeToolError(content);
          this.emit(session, {
            type: "tool_result",
            callId: tool.tool_call_id ?? "",
            name,
            ok,
            content: clipText(content, MAX_RESULT_CHARS),
          });
          if (ok && FILE_WRITING_TOOLS.has(name)) this.emit(session, { type: "files_changed" });
        }
      }
    }
  }

  private toApprovalItems(interrupts: unknown[]): ApprovalItem[] {
    const items: ApprovalItem[] = [];
    for (const interrupt of interrupts) {
      const value = (interrupt as { value?: unknown })?.value as {
        actionRequests?: Array<{ name?: string; args?: Record<string, unknown>; description?: string }>;
        reviewConfigs?: Array<{ actionName?: string; description?: string }>;
      };
      const descriptions = new Map((value?.reviewConfigs ?? []).map((c) => [c.actionName ?? "", c.description ?? ""]));
      for (const action of value?.actionRequests ?? []) {
        const name = action.name ?? "unknown";
        items.push({
          name,
          args: clipArgs(action.args ?? {}),
          description: action.description ?? descriptions.get(name) ?? "",
        });
      }
    }
    return items;
  }

  // ---------- 事件与持久化 ----------

  private emit(session: Session, event: ChatEvent): void {
    const stored: StoredEvent = {
      seq: (session.events.at(-1)?.seq ?? 0) + 1,
      ts: new Date().toISOString(),
      event,
    };
    session.events.push(stored);
    session.meta.updatedAt = stored.ts;
    fs.appendFileSync(this.eventsFile(session.meta.id), `${JSON.stringify(stored)}\n`, "utf8");
    this.saveMeta(session);
    this.broadcast(session, { kind: "event", stored });
  }

  private broadcast(session: Session, message: Parameters<Listener>[0]): void {
    for (const listener of session.listeners) {
      try {
        listener(message);
      } catch {
        // 单个订阅者异常（例如连接已断开）不能影响其他订阅者
      }
    }
  }

  private historyMessages(session: Session): Array<{ role: "user" | "assistant"; content: string }> {
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const { event } of session.events) {
      if (event.type === "user_message") messages.push({ role: "user", content: event.text });
      else if (event.type === "assistant_message") messages.push({ role: "assistant", content: event.text });
    }
    return messages;
  }

  private summary(session: Session): SessionSummary {
    return {
      id: session.meta.id,
      title: session.meta.title,
      updatedAt: session.meta.updatedAt,
      running: session.running,
    };
  }

  private metaFile(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  private eventsFile(id: string): string {
    return path.join(this.dir, `${id}.events.jsonl`);
  }

  private saveMeta(session: Session): void {
    fs.writeFileSync(this.metaFile(session.meta.id), JSON.stringify(session.meta, null, 2), "utf8");
  }

  private loadFromDisk(): void {
    for (const file of fs.readdirSync(this.dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dir, file), "utf8")) as SessionMeta;
        const events: StoredEvent[] = [];
        const eventsPath = this.eventsFile(meta.id);
        if (fs.existsSync(eventsPath)) {
          for (const line of fs.readFileSync(eventsPath, "utf8").split("\n")) {
            if (!line.trim()) continue;
            try {
              events.push(JSON.parse(line) as StoredEvent);
            } catch {
              // 进程异常退出可能留下半行，跳过即可
            }
          }
        }
        // 上次运行被中断时，补一个收尾事件，避免界面卡在“运行中”或悬空审批
        const last = events.at(-1)?.event.type;
        const interrupted = last !== undefined && last !== "turn_done" && last !== "user_message" ? true : last === "user_message";
        if (interrupted) {
          events.push({
            seq: (events.at(-1)?.seq ?? 0) + 1,
            ts: new Date().toISOString(),
            event: { type: "error", message: "服务重启，上一轮运行被中断" },
          });
        }
        this.sessions.set(meta.id, {
          meta,
          events,
          listeners: new Set(),
          running: false,
          pending: null,
          abort: null,
          needsReplay: events.length > 0,
        });
      } catch {
        // 损坏的存档不阻塞启动
      }
    }
  }
}
