import type {
  DecisionDto,
  FileEntry,
  HealthInfo,
  SessionDetail,
  SessionSummary,
} from "../../src/server/events";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw new Error(body.error ?? `请求失败（${res.status}）`);
  return body;
}

export const api = {
  health: () => request<HealthInfo>("/api/health"),
  listSessions: () => request<SessionSummary[]>("/api/sessions"),
  createSession: () => request<SessionSummary>("/api/sessions", { method: "POST" }),
  getSession: (id: string) => request<SessionDetail>(`/api/sessions/${id}`),
  deleteSession: (id: string) => request<{ ok: true }>(`/api/sessions/${id}`, { method: "DELETE" }),
  send: (id: string, text: string) =>
    request<{ ok: true }>(`/api/sessions/${id}/messages`, { method: "POST", body: JSON.stringify({ text }) }),
  decide: (id: string, requestId: string, decisions: DecisionDto[]) =>
    request<{ ok: true }>(`/api/sessions/${id}/approvals/${requestId}`, {
      method: "POST",
      body: JSON.stringify({ decisions }),
    }),
  cancel: (id: string) => request<{ ok: true }>(`/api/sessions/${id}/cancel`, { method: "POST" }),
  files: () => request<FileEntry[]>("/api/files"),
  fileContent: (path: string) =>
    request<{ path: string; content: string }>(`/api/files/content?path=${encodeURIComponent(path)}`),
  downloadUrl: (path: string) => `/api/files/download?path=${encodeURIComponent(path)}`,
};
