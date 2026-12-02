import fs from "node:fs";
import path from "node:path";
import type { FileEntry } from "./events.js";

/** 不对外暴露的顶层目录：知识库是输入而非产物，runs 是内部摘要。 */
const HIDDEN_TOP_LEVEL = new Set(["knowledge", "runs"]);

function walk(dir: string, base: string, out: FileEntry[], depth = 0): void {
  if (depth > 8 || !fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (depth === 0 && HIDDEN_TOP_LEVEL.has(entry.name)) continue;
    if (entry.isDirectory()) {
      walk(full, base, out, depth + 1);
    } else if (entry.isFile()) {
      const stat = fs.statSync(full);
      out.push({ path: rel, size: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
  }
}

export function listWorkspaceFiles(workspaceDir: string): FileEntry[] {
  const out: FileEntry[] = [];
  walk(workspaceDir, workspaceDir, out);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 把前端传来的相对路径解析为工作区内的绝对路径。
 *
 * 拒绝：绝对路径、`..` 穿越、隐藏的顶层目录、符号链接指向工作区之外。
 * 返回 null 表示不允许访问。
 */
export function resolveWorkspaceFile(workspaceDir: string, requested: string): string | null {
  if (!requested || requested.includes("\0") || path.isAbsolute(requested) || /^[A-Za-z]:/.test(requested)) {
    return null;
  }
  const normalized = path.posix.normalize(requested.replace(/\\/g, "/"));
  if (normalized.startsWith("../") || normalized === ".." || normalized.startsWith("/")) return null;
  const top = normalized.split("/")[0] ?? "";
  if (HIDDEN_TOP_LEVEL.has(top) || top.startsWith(".")) return null;

  const root = fs.realpathSync(workspaceDir);
  const target = path.resolve(root, normalized);
  if (!fs.existsSync(target)) return null;
  const real = fs.realpathSync(target);
  const rel = path.relative(root, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return fs.statSync(real).isFile() ? real : null;
}

const TEXT_EXT = new Set([".md", ".json", ".txt", ".csv", ".yml", ".yaml", ".log"]);

export function isTextFile(file: string): boolean {
  return TEXT_EXT.has(path.extname(file).toLowerCase());
}
