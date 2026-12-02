import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePaths } from "../src/config.js";
import {
  loadKnowledgeDocs,
  parseFrontmatter,
  searchKnowledgeDocs,
  tokenize,
  type KnowledgeDoc,
} from "../src/tools/knowledge.js";

const docs = loadKnowledgeDocs(resolvePaths().knowledge);

test("tokenize：中文按二元组切分，英文按词切分", () => {
  const tokens = tokenize("AIGC 应用开发");
  assert.ok(tokens.includes("aigc"));
  assert.ok(tokens.includes("应用"));
  assert.ok(tokens.includes("用开"));
  assert.ok(tokens.includes("开发"));
  assert.deepEqual(tokenize(""), []);
});

test("parseFrontmatter：解析 title / scope / tags 并保留正文", () => {
  const { meta, body } = parseFrontmatter(
    "---\ntitle: 测试文档\nscope: ops\ntags: [a, b]\n---\n# 正文\n内容"
  );
  assert.equal(meta.title, "测试文档");
  assert.equal(meta.scope, "ops");
  assert.ok(body.includes("# 正文"));
});

test("parseFrontmatter：没有 frontmatter 时整体作为正文", () => {
  const { meta, body } = parseFrontmatter("# 只有正文");
  assert.deepEqual(meta, {});
  assert.equal(body, "# 只有正文");
});

test("loadKnowledgeDocs：读取真实知识库，文档字段完整", () => {
  assert.ok(docs.length >= 4, `知识库文档过少: ${docs.length}`);
  for (const doc of docs) {
    assert.ok(doc.title.length > 0, `${doc.path} 缺少标题`);
    assert.ok(doc.content.length > 0, `${doc.path} 内容为空`);
    assert.ok(["course", "ops"].includes(doc.scope), `${doc.path} scope 非法: ${doc.scope}`);
  }
});

test("检索：退款率口径命中指标口径文档且排第一", () => {
  const hits = searchKnowledgeDocs(docs, "退款率 口径");
  assert.ok(hits.length > 0);
  assert.equal(hits[0]?.path, "metrics-glossary.md");
  assert.ok((hits[0]?.snippet.length ?? 0) > 0);
});

test("检索：scope 过滤只返回对应范围", () => {
  const hits = searchKnowledgeDocs(docs, "讲义 结构 案例", { scope: "course", topK: 10 });
  assert.ok(hits.length > 0);
  for (const hit of hits) {
    assert.equal(hit.scope, "course");
  }
});

test("检索：topK 生效且结果按分数降序", () => {
  const hits = searchKnowledgeDocs(docs, "课程 发布 审批", { topK: 2 });
  assert.equal(hits.length, 2);
  assert.ok((hits[0]?.score ?? 0) >= (hits[1]?.score ?? 0));
});

test("检索：同分时按路径排序，结果稳定", () => {
  const fixture: KnowledgeDoc[] = [
    { path: "b.md", title: "同名", scope: "course", tags: [], content: "相同内容" },
    { path: "a.md", title: "同名", scope: "course", tags: [], content: "相同内容" },
  ];
  const hits = searchKnowledgeDocs(fixture, "相同");
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ["a.md", "b.md"]
  );
});

test("检索：无匹配返回空数组", () => {
  const hits = searchKnowledgeDocs(docs, "量子纠缠退相干");
  assert.deepEqual(hits, []);
});

test("检索：空查询返回空数组", () => {
  assert.deepEqual(searchKnowledgeDocs(docs, "   "), []);
});
