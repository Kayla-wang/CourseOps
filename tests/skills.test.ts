import { test } from "node:test";
import assert from "node:assert/strict";
import { listSkills } from "deepagents";
import { resolvePaths } from "../src/config.js";

const skills = listSkills({ projectSkillsDir: resolvePaths().skills });

test("技能目录可被 deepagents 解析", () => {
  assert.ok(skills.length >= 2, `未发现技能，实际 ${skills.length}`);
  const names = skills.map((skill) => skill.name).sort();
  assert.deepEqual(names, ["brief-writer", "order-analysis"]);
});

test("每个技能都有合法的 name / description / 路径", () => {
  for (const skill of skills) {
    assert.match(skill.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(skill.description.length > 0);
    assert.ok(skill.description.length <= 1024);
    assert.ok(skill.path.endsWith("SKILL.md"));
  }
});
