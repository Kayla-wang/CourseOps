import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 项目根目录。
 *
 * 源码运行时是 `<root>/src/config.ts`，打包后是 `<root>/dist/config.js`，
 * 两种情况向上一级都落在仓库根，因此同一套路径推导在开发与生产下都成立。
 */
export const PROJECT_ROOT = path.resolve(HERE, "..");

export interface CourseOpsPaths {
  /** 仓库根目录 */
  root: string;
  /** 课程产物与知识库所在的工作区 */
  workspace: string;
  /** 技能资源目录（只读） */
  skills: string;
  /** 长期记忆模板目录 */
  memories: string;
  /** 订单等业务数据 */
  data: string;
  /** 结构化日志目录 */
  logs: string;
  /** 知识库文档目录 */
  knowledge: string;
  /** 订单数据文件 */
  ordersFile: string;
}

export function resolvePaths(root: string = PROJECT_ROOT): CourseOpsPaths {
  const workspace = path.join(root, "workspace");
  return {
    root,
    workspace,
    skills: path.join(root, "skills"),
    memories: path.join(root, "memories"),
    data: path.join(root, "data"),
    logs: path.join(root, "logs"),
    knowledge: path.join(workspace, "knowledge"),
    ordersFile: path.join(root, "data", "orders.json"),
  };
}

export interface ModelSettings {
  model: string;
  temperature: number;
  apiKey?: string;
  baseURL?: string;
}

export function readModelSettings(env: NodeJS.ProcessEnv = process.env): ModelSettings {
  const rawTemperature = Number(env.COURSEOPS_TEMPERATURE ?? "0");
  return {
    model: env.COURSEOPS_MODEL?.trim() || "gpt-4.1",
    temperature: Number.isFinite(rawTemperature) ? rawTemperature : 0,
    apiKey: env.OPENAI_API_KEY?.trim() || undefined,
    baseURL: env.OPENAI_BASE_URL?.trim() || undefined,
  };
}

/**
 * 运行前的最小配置校验。
 *
 * 错误信息直接告诉用户缺什么、该改哪个文件，避免 agent 跑到一半才因为
 * 401 失败。
 */
export function assertModelConfigured(settings: ModelSettings): void {
  if (!settings.apiKey) {
    throw new Error(
      "缺少 OPENAI_API_KEY。请复制 .env.example 为 .env 并填入可用的 OpenAI 兼容密钥；" +
        "也可以通过 COURSEOPS_MODEL / OPENAI_BASE_URL 指向自建兼容端点。"
    );
  }
}
