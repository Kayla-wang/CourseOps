import type { SubAgent } from "deepagents";
import type { StructuredTool } from "langchain";
import { COURSE_QA_REVIEWER_PROMPT, COURSE_RESEARCHER_PROMPT } from "./prompts.js";

export interface SubagentDeps {
  knowledge: StructuredTool;
  metrics: StructuredTool;
}

/**
 * 子代理层：研究与审查都跑在独立上下文里。
 *
 * - 调研子代理只看知识库，避免把主线程的长上下文带偏；
 * - 审查子代理额外拿到订单指标工具，用来核对材料里的数字。
 * 两者都不继承主代理的技能，也不持有敏感工具——发布与触达只能由主代理发起。
 */
export function createCourseOpsSubagents(deps: SubagentDeps): SubAgent[] {
  return [
    {
      name: "course-researcher",
      description:
        "资料检索与归纳。把课程主题、人群、案例素材、政策约束的调研交给它，" +
        "返回结构化简报（结论 / 依据 / 缺口 / 建议）。适用于需要检索知识库资料的场景。",
      systemPrompt: COURSE_RESEARCHER_PROMPT,
      tools: [deps.knowledge],
    },
    {
      name: "course-qa-reviewer",
      description:
        "质量审查与风险评估。把讲义、运营方案、发布计划交给它，" +
        "返回审查结论与问题清单。适用于交付前的最终把关。",
      systemPrompt: COURSE_QA_REVIEWER_PROMPT,
      tools: [deps.knowledge, deps.metrics],
    },
  ];
}
