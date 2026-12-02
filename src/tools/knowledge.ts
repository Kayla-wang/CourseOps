import fs from "node:fs";
import path from "node:path";
import { tool } from "langchain";
import { z } from "zod";
import { logEvent } from "../observability/logger.js";

export interface KnowledgeDoc {
  /** 相对知识库根目录的路径，例如 `ops-compliance.md` */
  path: string;
  title: string;
  /** course / ops，用于按范围过滤 */
  scope: string;
  tags: string[];
  content: string;
}

export interface KnowledgeHit {
  path: string;
  title: string;
  scope: string;
  score: number;
  snippet: string;
}

export interface SearchOptions {
  topK?: number;
  scope?: "all" | "course" | "ops";
}

interface Frontmatter {
  meta: Record<string, string>;
  body: string;
}

/** 解析极简的 YAML frontmatter（只支持 `key: value` 与 `tags: [a, b]`）。 */
export function parseFrontmatter(raw: string): Frontmatter {
  if (!raw.startsWith("---")) {
    return { meta: {}, body: raw };
  }
  const end = raw.indexOf("\n---", 3);
  if (end === -1) {
    return { meta: {}, body: raw };
  }
  const header = raw.slice(3, end).trim();
  const body = raw.slice(raw.indexOf("\n", end + 1) + 1);
  const meta: Record<string, string> = {};
  for (const line of header.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1];
    const value = match[2];
    if (!key || value === undefined) continue;
    meta[key] = value.trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body };
}

function firstHeading(body: string): string | undefined {
  const match = /^#\s+(.+)$/m.exec(body);
  return match?.[1]?.trim();
}

function parseTags(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((tag) => tag.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function walkMarkdown(dir: string, base = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkMarkdown(full, base));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(full);
    }
  }
  return files.sort();
}

/** 递归读取知识库目录下的所有 Markdown 文档。 */
export function loadKnowledgeDocs(knowledgeDir: string): KnowledgeDoc[] {
  return walkMarkdown(knowledgeDir).map((file) => {
    const raw = fs.readFileSync(file, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    const relative = path.relative(knowledgeDir, file).split(path.sep).join("/");
    return {
      path: relative,
      title: meta.title ?? firstHeading(body) ?? path.basename(file, ".md"),
      scope: meta.scope ?? "course",
      tags: parseTags(meta.tags),
      content: body,
    };
  });
}

/**
 * 中英文混合分词。
 *
 * 英文/数字按词切；中文没有空格，用二元组（bigram）近似，
 * 这样「退款率」能匹配到「退款」与「款率」，检索召回足够用且完全确定。
 */
export function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];
  const latin = normalized.match(/[a-z0-9][a-z0-9_-]*/g) ?? [];
  tokens.push(...latin);
  const cjkRuns = normalized.match(/[一-鿿]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function snippetFor(doc: KnowledgeDoc, tokens: string[]): string {
  const body = doc.content;
  const lower = body.toLowerCase();
  let at = -1;
  for (const token of tokens) {
    at = lower.indexOf(token);
    if (at !== -1) break;
  }
  if (at === -1) {
    return body.replace(/\s+/g, " ").trim().slice(0, 120);
  }
  const start = Math.max(0, at - 40);
  const end = Math.min(body.length, at + 80);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return `${prefix}${body.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

/**
 * 关键词打分检索。
 *
 * 权重：标题 3、小标题 2、正文 1；同分按路径字典序，保证结果稳定可测。
 */
export function searchKnowledgeDocs(
  docs: KnowledgeDoc[],
  query: string,
  options: SearchOptions = {}
): KnowledgeHit[] {
  const topK = options.topK ?? 3;
  const scope = options.scope ?? "all";
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0) return [];

  const hits: KnowledgeHit[] = [];
  for (const doc of docs) {
    if (scope !== "all" && doc.scope !== scope) continue;
    const title = doc.title.toLowerCase();
    const headings = doc.content
      .split(/\r?\n/)
      .filter((line) => line.startsWith("#"))
      .join("\n")
      .toLowerCase();
    const body = doc.content.toLowerCase();

    let score = 0;
    for (const token of queryTokens) {
      score += 3 * countOccurrences(title, token);
      score += 2 * countOccurrences(headings, token);
      score += countOccurrences(body, token);
    }
    if (score <= 0) continue;
    hits.push({
      path: doc.path,
      title: doc.title,
      scope: doc.scope,
      score,
      snippet: snippetFor(doc, queryTokens),
    });
  }

  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return hits.slice(0, Math.max(1, topK));
}

/** 业务工具：在课程知识库中做关键词检索。 */
export function createSearchKnowledgeBaseTool(knowledgeDir: string) {
  return tool(
    async (input: { query: string; topK?: number; scope?: "all" | "course" | "ops" }) => {
      const topK = input.topK ?? 3;
      const scope = input.scope ?? "all";
      const docs = loadKnowledgeDocs(knowledgeDir);
      const hits = searchKnowledgeDocs(docs, input.query, { topK, scope });
      logEvent("tool.search_knowledge_base", {
        query: input.query,
        topK,
        scope,
        docs: docs.length,
        hits: hits.length,
      });
      return {
        query: input.query,
        scope,
        hits,
        note:
          hits.length === 0
            ? `知识库中没有与「${input.query}」直接相关的内容，可以换个关键词或直接告知检索失败。`
            : undefined,
      };
    },
    {
      name: "search_knowledge_base",
      description:
        "在课程运营知识库中检索资料（研发流程、讲义规范、合规红线、指标口径等）。" +
        "返回标题、路径、相关度与片段；资料不足时应明确说明，不要臆造。",
      schema: z.object({
        query: z.string().min(1).describe("检索关键词，例如「退款率 口径」「讲义 案例 结构」"),
        topK: z.number().int().min(1).max(10).default(3).describe("返回条数，默认 3"),
        scope: z
          .enum(["all", "course", "ops"])
          .default("all")
          .describe("检索范围：course 课程研发 / ops 运营合规 / all 全部"),
      }),
    }
  );
}
