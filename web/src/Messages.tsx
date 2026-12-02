import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ApprovalItem, DecisionDto, StoredEvent } from "../../src/server/events";

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

const TOOL_LABELS: Record<string, string> = {
  task: "委派子代理",
  write_todos: "更新计划",
  read_file: "读取文件",
  write_file: "写入文件",
  edit_file: "编辑文件",
  ls: "列出目录",
  glob: "查找文件",
  grep: "搜索内容",
  search_knowledge_base: "检索知识库",
  get_order_metrics: "查询订单指标",
  write_release_ticket: "创建发布工单",
  send_course_email: "发送课程邮件",
};

function toolTitle(name: string, args: Record<string, unknown>): string {
  const label = TOOL_LABELS[name] ?? name;
  if (name === "task") {
    const agent = typeof args.subagent_type === "string" ? args.subagent_type : "";
    return agent ? `${label} · ${agent}` : label;
  }
  const target = args.file_path ?? args.path ?? args.query ?? args.courseId;
  return typeof target === "string" ? `${label} · ${target}` : label;
}

function ToolBlock({ call, result }: { call: Extract<StoredEvent["event"], { type: "tool_call" }>; result?: Extract<StoredEvent["event"], { type: "tool_result" }> }) {
  const [open, setOpen] = useState(false);
  const status = !result ? "running" : result.ok ? "ok" : "error";
  return (
    <div className={`tool tool-${status}`}>
      <button className="tool-head" onClick={() => setOpen(!open)}>
        <span className="tool-dot" />
        <span className="tool-title">{toolTitle(call.name, call.args)}</span>
        <span className="tool-state">{status === "running" ? "执行中" : status === "ok" ? "完成" : "失败"}</span>
        <span className="tool-caret">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="tool-body">
          <div className="tool-label">参数</div>
          <pre>{JSON.stringify(call.args, null, 2)}</pre>
          {result && (
            <>
              <div className="tool-label">结果</div>
              <pre>{result.content}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ApprovalCard({
  requestId,
  items,
  decided,
  onDecide,
}: {
  requestId: string;
  items: ApprovalItem[];
  decided: DecisionDto[] | null;
  onDecide: (requestId: string, decisions: DecisionDto[]) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (type: "approve" | "reject") => {
    setBusy(true);
    setError("");
    try {
      const decision: DecisionDto = type === "approve" ? { type } : { type, message: reason.trim() || "人工拒绝" };
      await onDecide(requestId, items.map(() => decision));
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交失败");
      setBusy(false);
    }
  };

  return (
    <div className={`approval ${decided ? "approval-done" : ""}`}>
      <div className="approval-title">{decided ? "审批已处理" : "⚠ 需要你的审批"}</div>
      {items.map((item, index) => (
        <div key={index} className="approval-item">
          <div className="approval-name">{TOOL_LABELS[item.name] ?? item.name}</div>
          {item.description && <div className="approval-desc">{item.description}</div>}
          <pre>{JSON.stringify(item.args, null, 2)}</pre>
        </div>
      ))}
      {decided ? (
        <div className="approval-result">
          {decided[0]?.type === "approve" ? "✅ 已批准" : `❌ 已拒绝${decided[0]?.message ? `：${decided[0].message}` : ""}`}
        </div>
      ) : (
        <>
          <input
            className="approval-reason"
            placeholder="拒绝原因（可选）"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={busy}
          />
          <div className="approval-actions">
            <button className="btn btn-primary" disabled={busy} onClick={() => submit("approve")}>批准</button>
            <button className="btn" disabled={busy} onClick={() => submit("reject")}>拒绝</button>
          </div>
          {error && <div className="error-text">{error}</div>}
        </>
      )}
    </div>
  );
}

export function MessageList({
  events,
  streaming,
  running,
  onDecide,
}: {
  events: StoredEvent[];
  streaming: string;
  running: boolean;
  onDecide: (requestId: string, decisions: DecisionDto[]) => Promise<void>;
}) {
  const results = new Map<string, Extract<StoredEvent["event"], { type: "tool_result" }>>();
  const decisions = new Map<string, DecisionDto[]>();
  for (const { event } of events) {
    if (event.type === "tool_result") results.set(event.callId, event);
    if (event.type === "approval_decision") decisions.set(event.requestId, event.decisions);
  }

  return (
    <div className="messages">
      {events.map(({ seq, event }) => {
        switch (event.type) {
          case "user_message":
            return (
              <div key={seq} className="msg msg-user">
                <div className="bubble">{event.text}</div>
              </div>
            );
          case "assistant_message":
            return (
              <div key={seq} className="msg msg-assistant">
                <Markdown text={event.text} />
              </div>
            );
          case "tool_call":
            return <ToolBlock key={seq} call={event} result={results.get(event.callId)} />;
          case "approval_request":
            return (
              <ApprovalCard
                key={seq}
                requestId={event.requestId}
                items={event.items}
                decided={decisions.get(event.requestId) ?? null}
                onDecide={onDecide}
              />
            );
          case "error":
            return (
              <div key={seq} className="notice notice-error">
                {event.message}
              </div>
            );
          case "turn_done":
            return (
              <div key={seq} className="notice">
                本轮完成 · {(event.durationMs / 1000).toFixed(1)}s
              </div>
            );
          default:
            return null;
        }
      })}
      {streaming && (
        <div className="msg msg-assistant msg-streaming">
          <Markdown text={streaming} />
        </div>
      )}
      {running && !streaming && <div className="thinking">思考中…</div>}
    </div>
  );
}
