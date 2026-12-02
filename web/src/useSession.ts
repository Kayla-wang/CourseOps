import { useCallback, useEffect, useRef, useState } from "react";
import type { StoredEvent, TodoItem } from "../../src/server/events";
import { api } from "./api";

export interface SessionView {
  events: StoredEvent[];
  /** 正在生成中的 token 流（尚未成为正式 assistant_message） */
  streaming: string;
  running: boolean;
  todos: TodoItem[];
  loading: boolean;
  connected: boolean;
}

const EMPTY: SessionView = {
  events: [],
  streaming: "",
  running: false,
  todos: [],
  loading: false,
  connected: true,
};

function deriveTodos(events: StoredEvent[]): TodoItem[] {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!.event;
    if (event.type === "todos") return event.todos;
  }
  return [];
}

/** 根据事件序列判断本轮是否仍在运行：最后一条 user_message 之后没有 turn_done。 */
function deriveRunning(events: StoredEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const type = events[i]!.event.type;
    if (type === "turn_done") return false;
    if (type === "user_message") return true;
  }
  return false;
}

export function useSession(
  sessionId: string | null,
  onFilesChanged: () => void,
  onActivity: () => void
) {
  const [view, setView] = useState<SessionView>(EMPTY);
  const lastSeq = useRef(0);
  const filesCb = useRef(onFilesChanged);
  const activityCb = useRef(onActivity);
  filesCb.current = onFilesChanged;
  activityCb.current = onActivity;

  useEffect(() => {
    lastSeq.current = 0;
    if (!sessionId) {
      setView(EMPTY);
      return;
    }

    let cancelled = false;
    let source: EventSource | null = null;
    setView({ ...EMPTY, loading: true });

    api
      .getSession(sessionId)
      .then((detail) => {
        if (cancelled) return;
        lastSeq.current = detail.events.at(-1)?.seq ?? 0;
        setView({
          events: detail.events,
          streaming: "",
          running: detail.running || deriveRunning(detail.events),
          todos: deriveTodos(detail.events),
          loading: false,
          connected: true,
        });

        source = new EventSource(`/api/sessions/${sessionId}/stream?after=${lastSeq.current}`);
        source.onopen = () => setView((v) => ({ ...v, connected: true }));
        // EventSource 会自动重连，并带上 Last-Event-ID；这里只需标记连接状态
        source.onerror = () => setView((v) => ({ ...v, connected: false }));

        source.addEventListener("delta", (message) => {
          const { text } = JSON.parse((message as MessageEvent).data) as { text: string };
          setView((v) => ({ ...v, streaming: v.streaming + text }));
        });

        source.addEventListener("event", (message) => {
          const stored = JSON.parse((message as MessageEvent).data) as StoredEvent;
          if (stored.seq <= lastSeq.current) return;
          lastSeq.current = stored.seq;
          const type = stored.event.type;
          setView((v) => {
            const events = [...v.events, stored];
            return {
              ...v,
              events,
              // 正式消息或工具调用到达后，之前累积的 token 流已被其取代
              streaming: type === "assistant_message" || type === "tool_call" || type === "turn_done" ? "" : v.streaming,
              running: type === "turn_done" ? false : type === "user_message" ? true : v.running,
              todos: type === "todos" ? stored.event.todos : v.todos,
            };
          });
          if (type === "files_changed") filesCb.current();
          if (type === "turn_done") {
            filesCb.current();
            activityCb.current();
          }
        });
      })
      .catch(() => {
        if (!cancelled) setView({ ...EMPTY, loading: false, connected: false });
      });

    return () => {
      cancelled = true;
      source?.close();
    };
  }, [sessionId]);

  const send = useCallback(
    async (text: string) => {
      if (!sessionId) return;
      await api.send(sessionId, text);
      activityCb.current();
    },
    [sessionId]
  );

  return { view, send };
}
