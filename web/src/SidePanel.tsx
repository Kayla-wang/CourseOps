import { useEffect, useMemo, useState } from "react";
import type { FileEntry, TodoItem } from "../../src/server/events";
import { api } from "./api";
import { Markdown } from "./Messages";

type Tab = "plan" | "files";

const STATUS_ICON: Record<TodoItem["status"], string> = {
  pending: "○",
  in_progress: "◐",
  completed: "●",
};

function Plan({ todos }: { todos: TodoItem[] }) {
  if (todos.length === 0) return <div className="empty">还没有计划。发出需求后，代理会先拆解任务。</div>;
  const done = todos.filter((t) => t.status === "completed").length;
  return (
    <div>
      <div className="progress">
        <div className="progress-bar" style={{ width: `${(done / todos.length) * 100}%` }} />
      </div>
      <div className="progress-text">
        {done} / {todos.length} 已完成
      </div>
      <ul className="todos">
        {todos.map((todo, index) => (
          <li key={index} className={`todo todo-${todo.status}`}>
            <span className="todo-icon">{STATUS_ICON[todo.status]}</span>
            <span>{todo.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function groupByFolder(files: FileEntry[]): Array<[string, FileEntry[]]> {
  const groups = new Map<string, FileEntry[]>();
  for (const file of files) {
    const index = file.path.lastIndexOf("/");
    const folder = index === -1 ? "（根目录）" : file.path.slice(0, index);
    groups.set(folder, [...(groups.get(folder) ?? []), file]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function Files({ files, refreshKey }: { files: FileEntry[]; refreshKey: number }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const groups = useMemo(() => groupByFolder(files), [files]);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    api
      .fileContent(selected)
      .then((r) => !cancelled && setContent(r.content))
      .catch((e: Error) => !cancelled && (setContent(""), setError(e.message)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [selected, refreshKey]);

  if (selected) {
    const isMarkdown = selected.toLowerCase().endsWith(".md");
    return (
      <div className="preview">
        <div className="preview-bar">
          <button className="btn btn-small" onClick={() => setSelected(null)}>← 返回</button>
          <span className="preview-path" title={selected}>{selected}</span>
          <a className="btn btn-small" href={api.downloadUrl(selected)}>下载</a>
        </div>
        {loading && <div className="empty">加载中…</div>}
        {error && <div className="error-text">{error}</div>}
        {!loading && !error && (isMarkdown ? <Markdown text={content} /> : <pre className="raw">{content}</pre>)}
      </div>
    );
  }

  if (files.length === 0) return <div className="empty">暂无产物。生成的讲义、工单会出现在这里。</div>;
  return (
    <div>
      {groups.map(([folder, items]) => (
        <div key={folder} className="folder">
          <div className="folder-name">{folder}</div>
          {items.map((file) => (
            <button key={file.path} className="file" onClick={() => setSelected(file.path)}>
              <span>{file.path.split("/").pop()}</span>
              <span className="file-size">{file.size < 1024 ? `${file.size} B` : `${(file.size / 1024).toFixed(1)} KB`}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

export function SidePanel({
  todos,
  files,
  refreshKey,
}: {
  todos: TodoItem[];
  files: FileEntry[];
  refreshKey: number;
}) {
  const [tab, setTab] = useState<Tab>("plan");
  return (
    <aside className="side">
      <div className="tabs">
        <button className={tab === "plan" ? "tab tab-active" : "tab"} onClick={() => setTab("plan")}>
          计划{todos.length > 0 && <span className="badge">{todos.length}</span>}
        </button>
        <button className={tab === "files" ? "tab tab-active" : "tab"} onClick={() => setTab("files")}>
          产物{files.length > 0 && <span className="badge">{files.length}</span>}
        </button>
      </div>
      <div className="side-body">
        {tab === "plan" ? <Plan todos={todos} /> : <Files files={files} refreshKey={refreshKey} />}
      </div>
    </aside>
  );
}
