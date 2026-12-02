import { useCallback, useEffect, useRef, useState } from "react";
import type { DecisionDto, FileEntry, HealthInfo, SessionSummary } from "../../src/server/events";
import { api } from "./api";
import { MessageList } from "./Messages";
import { SidePanel } from "./SidePanel";
import { useSession } from "./useSession";

const EXAMPLES = [
  "为 CRS-103 AIGC 应用开发实战做上线前评审：先调研，写讲义到工作区，再让 QA 审查",
  "分析全部订单数据，找出退款率最高的课程并给出建议",
  "为一门「数据分析入门」新课程设计大纲和首章讲义，面向零基础职场新人",
];

export default function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [filesKey, setFilesKey] = useState(0);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [input, setInput] = useState("");
  const [sendError, setSendError] = useState("");
  const [booting, setBooting] = useState(true);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  const refreshSessions = useCallback(() => {
    api.listSessions().then(setSessions).catch(() => undefined);
  }, []);
  const refreshFiles = useCallback(() => {
    api.files().then((f) => (setFiles(f), setFilesKey((k) => k + 1))).catch(() => undefined);
  }, []);

  const { view, send } = useSession(activeId, refreshFiles, refreshSessions);

  // 启动：健康检查 + 会话列表 + 产物
  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null));
    refreshFiles();
    api
      .listSessions()
      .then((list) => {
        setSessions(list);
        setActiveId(list[0]?.id ?? null);
      })
      .catch(() => undefined)
      .finally(() => setBooting(false));
  }, [refreshFiles]);

  // 仅当用户停留在底部时才自动滚动，避免打断向上翻阅
  useEffect(() => {
    if (pinnedRef.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [view.events.length, view.streaming]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const newSession = async () => {
    const created = await api.createSession();
    setSessions((list) => [created, ...list]);
    setActiveId(created.id);
    return created.id;
  };

  const submit = async (text: string) => {
    const content = text.trim();
    if (!content || view.running) return;
    setSendError("");
    try {
      if (!activeId) {
        // 没有会话时先建一个，再等订阅就绪后发送
        const id = await newSession();
        await new Promise((resolve) => setTimeout(resolve, 150));
        await api.send(id, content);
        refreshSessions();
      } else {
        await send(content);
      }
      setInput("");
      pinnedRef.current = true;
    } catch (e) {
      setSendError(e instanceof Error ? e.message : "发送失败");
    }
  };

  const decide = async (requestId: string, decisions: DecisionDto[]) => {
    if (activeId) await api.decide(activeId, requestId, decisions);
  };

  const removeSession = async (id: string) => {
    if (!window.confirm("删除这个会话？对话记录将无法恢复（已生成的产物文件不受影响）。")) return;
    try {
      await api.deleteSession(id);
      const rest = sessions.filter((s) => s.id !== id);
      setSessions(rest);
      if (activeId === id) setActiveId(rest[0]?.id ?? null);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "删除失败");
    }
  };

  const empty = view.events.length === 0 && !view.loading;

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">CourseOps</div>
        <button className="btn btn-primary btn-block" onClick={() => void newSession()}>＋ 新对话</button>
        <div className="session-list">
          {sessions.map((s) => (
            <div key={s.id} className={s.id === activeId ? "session session-active" : "session"}>
              <button className="session-main" onClick={() => setActiveId(s.id)}>
                <span className="session-title">{s.title}</span>
                {s.running && <span className="session-live">运行中</span>}
              </button>
              <button className="session-del" title="删除" onClick={() => void removeSession(s.id)}>×</button>
            </div>
          ))}
        </div>
        <div className="sidebar-foot">
          {health ? (
            <>
              <div>模型：{health.model}</div>
              <div>邮件审批：开启</div>
              <div>工单审批：{health.requireTicketApproval ? "开启" : "关闭"}</div>
            </>
          ) : (
            <div className="error-text">后端未连接</div>
          )}
        </div>
      </nav>

      <main className="chat">
        {health && !health.keyConfigured && (
          <div className="banner">未检测到 OPENAI_API_KEY，请在 .env 中配置后重启服务。</div>
        )}
        {!view.connected && activeId && <div className="banner">与服务器的连接已断开，正在重连…</div>}

        <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
          {booting || view.loading ? (
            <div className="empty">加载中…</div>
          ) : empty ? (
            <div className="welcome">
              <h1>用一句话描述你的课程需求</h1>
              <p>代理会先做计划，再调研、写讲义、做质量审查，产物在右侧「产物」里查看。</p>
              <div className="examples">
                {EXAMPLES.map((example) => (
                  <button key={example} className="example" onClick={() => void submit(example)}>
                    {example}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <MessageList events={view.events} streaming={view.streaming} running={view.running} onDecide={decide} />
          )}
          <div ref={bottomRef} />
        </div>

        <div className="composer">
          {sendError && <div className="error-text">{sendError}</div>}
          <div className="composer-row">
            <textarea
              value={input}
              rows={2}
              placeholder={view.running ? "运行中，完成后可继续追问…" : "描述需求，Enter 发送，Shift+Enter 换行"}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submit(input);
                }
              }}
            />
            {view.running ? (
              <button className="btn" onClick={() => activeId && void api.cancel(activeId)}>停止</button>
            ) : (
              <button className="btn btn-primary" disabled={!input.trim()} onClick={() => void submit(input)}>
                发送
              </button>
            )}
          </div>
        </div>
      </main>

      <SidePanel todos={view.todos} files={files} refreshKey={filesKey} />
    </div>
  );
}
