# CourseOps · 课程研发运营智能体

基于 [`deepagents`](https://github.com/langchain-ai/deepagentsjs)（LangGraph）构建的多层代理系统：
主代理负责规划与协调，子代理负责调研与审查，技能按需加载，虚拟文件系统按用途分流，
敏感动作必须人工审批，全过程留下结构化日志与执行摘要。

```
课程研发运营智能体（CourseOps 主代理）
├── 核心职责：全流程协调、任务分配、结果汇总
├── 内置能力：规划、文件系统、人工审批、长期记忆
├── 子代理层
│   ├── course-researcher      资料检索与归纳
│   └── course-qa-reviewer     质量审查与风险评估
├── 技能层
│   ├── brief-writer           课程讲义生成
│   └── order-analysis         订单指标分析
├── 存储层（CompositeBackend 路由）
│   ├── /workspace/ → FilesystemBackend   课程产物
│   ├── /memories/  → StoreBackend        长期运营规则
│   ├── /skills/    → FilesystemBackend   技能资源（只读）
│   └── 默认         → StateBackend        临时状态
├── 工具层
│   ├── 业务工具：search_knowledge_base、get_order_metrics
│   └── 敏感工具：write_release_ticket、send_course_email（需审批）
└── 可观测层：结构化日志、执行摘要、审批记录
```

## 环境要求

- **Node.js ≥ 20**（`deepagents` 1.x 依赖 Node 18+ 的 `ReadableStream` 等全局能力，实测 Node 16 无法加载）
- 一个 OpenAI 兼容的模型端点与密钥

## 使用其他模型（如 DeepSeek）

模型通过 `ChatOpenAI` 接入，任何 OpenAI 兼容端点都能用，只需改 `.env`：

```
OPENAI_API_KEY=<DeepSeek 的 key>
OPENAI_BASE_URL=https://api.deepseek.com
COURSEOPS_MODEL=deepseek-chat
```

要求：模型必须支持工具调用（子代理委派、文件读写、审批都依赖它）。
`deepseek-reasoner` 这类思考模式模型在多轮工具调用中可能有兼容问题，建议先用 `deepseek-chat`。
模型名与端点以服务商官方文档为准；该配置尚未用真实 DeepSeek 端点验证。

## 网页界面

除了命令行，也可以通过网页对话来生成课程：

```bash
npm run web:build   # 首次或前端改动后构建一次
npm run web         # 启动服务 → http://127.0.0.1:3001

npm run web:dev     # 开发模式：后端 3001 + Vite 热更新 5173（访问 5173）
```

- **对话区**：流式显示回复；工具调用与子代理委派折叠成一行，点开可看参数和结果。
- **审批**：邮件等敏感动作在对话里弹出审批卡片，点「批准 / 拒绝」即可（可填拒绝原因）。
- **右侧面板**：「计划」实时显示任务拆解进度；「产物」列出工作区生成的讲义、工单，可预览 Markdown 和下载。
- **多会话**：左侧列表切换；同一会话内可连续追问（共享上下文）。对话记录保存在 `.courseops/sessions/`，重启服务后仍在。
- **安全**：服务只监听 `127.0.0.1`，没有登录鉴权，不要直接暴露到公网。文件接口限定在 `workspace/` 内，拒绝路径穿越，并隐藏 `knowledge/` 与 `runs/`。

已知限制：模型的「检查点」在内存里，服务重启后同一会话的第一条追问会把历史对话文本回灌给模型，
能延续对话，但看不到之前的工具调用细节。

## 快速开始

```bash
npm install
cp .env.example .env        # 填入 OPENAI_API_KEY，可选模型与 base URL

npm run demo                # 自动批准模式跑一个完整示例
npm run dev -- "为 CRS-103 AIGC 应用开发实战做上线前评审，并准备发布工单"
npm test                    # 45 个测试，全部离线运行
npm run build && npm start -- "分析近 30 天订单指标"
```

交互式运行时，遇到敏感动作会暂停并询问是否批准：

```
⚠️  敏感动作待审批：write_release_ticket
   创建课程发布工单会把课程推入发布流程，请确认课程 ID、版本号与发布渠道。
   参数：{ "courseId": "CRS-103", "version": "v1.2.0", "channel": "internal" }
   批准执行？(y/N)
```

## 能力映射

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| 规划与任务分解 | `write_todos`（deepagents 内置）+ `src/prompts.ts` | 主代理接到任务先拆解计划 |
| 虚拟文件系统 | `src/backend.ts` | `CompositeBackend` 按前缀路由到三个后端，并声明权限规则 |
| 子代理委派 | `src/subagents.ts` | 调研与审查跑在隔离上下文，只拿到各自需要的工具 |
| 技能系统 | `skills/*/SKILL.md` + `src/agent.ts` | 渐进式加载：先看到技能描述，需要时才读全文 |
| 人工审批 | `src/agent.ts`（`interruptOn`）+ `src/runner.ts` | 敏感工具挂起，批准后恢复，拒绝则跳过执行 |
| 长期记忆 | `src/backend.ts`（StoreBackend）+ `memories/AGENTS.md` | 跨任务持久化，首次运行播种模板，之后保留累积内容 |
| 可观测性 | `src/observability/` | JSONL 日志、Markdown/JSON 摘要、审批记录 |

## 存储路由

| 虚拟路径 | 后端 | 内容 | 权限 |
| --- | --- | --- | --- |
| `/workspace/` | Filesystem（`workspace/`） | 讲义、工单、outbox、运行摘要 | 可读写 |
| `/memories/` | Store（LangGraph BaseStore） | `AGENTS.md` 长期运营规则 | 可读写 |
| `/skills/` | Filesystem（`skills/`） | `brief-writer`、`order-analysis` | **只读** |
| 其他 | State（随检查点） | 临时草稿 | 默认 |

写入 `/skills/**` 会被权限规则直接拒绝，避免 agent 修改技能定义来「绕过」约束。

## 工具

| 工具 | 类型 | 行为 |
| --- | --- | --- |
| `search_knowledge_base` | 只读 | 中英文混合分词检索知识库，返回标题、路径、分数与片段 |
| `get_order_metrics` | 只读 | 计算成交额、退款率、客单价、课程/渠道构成与时序趋势 |
| `write_release_ticket` | **敏感** | 生成发布工单文件（`workspace/releases/`），不触发外部发布 |
| `send_course_email` | **敏感** | 邮件写入 `workspace/outbox/` 队列，**不做真实投递** |

敏感工具本身没有审批分支：拦截由 deepagents 的 HITL 中间件按 `interruptOn` 强制执行，
工具内部只负责执行。这样即使用户直接调用工具，也不会误以为「工具自己会审批」。

## 审批语义

- **默认只有 `send_course_email` 需要审批**；`write_release_ticket` 只写本地文件，默认直接执行。
  在 `.env` 设置 `COURSEOPS_REQUIRE_TICKET_APPROVAL=true` 可恢复工单审批。
- 允许的决定只有 `approve` / `reject`（没有 edit/respond，避免中途改写敏感参数）。
- 没有配置审批回调时**默认拒绝**——宁可少做，不可误发。
- 拒绝后模型会收到拒绝原因，应当给出替代方案，而不是重复提交同一动作。

## 目录结构

```
src/
├── index.ts              CLI 入口（参数解析、交互式审批）
├── agent.ts              主代理组装（工具、子代理、技能、审批、权限）
├── runner.ts             运行循环：调用 → 挂起 → 审批 → 恢复 → 汇总
├── backend.ts            CompositeBackend 路由、权限规则、长期记忆播种
├── config.ts             路径与模型配置
├── prompts.ts            主代理 / 调研 / 审查三套提示词
├── subagents.ts          子代理定义
├── tools/
│   ├── knowledge.ts      知识库检索（含分词与打分，纯函数可测）
│   ├── metrics.ts        订单指标（纯函数可测，窗口锚定数据而非当前时间）
│   └── sensitive.ts      发布工单 / 课程邮件
└── observability/
    ├── logger.ts         JSONL 结构化日志
    └── summary.ts        运行摘要渲染与落盘

skills/{brief-writer,order-analysis}/SKILL.md
memories/AGENTS.md        长期运营规则模板
workspace/knowledge/      种子知识库（流程、讲义规范、合规红线、指标口径）
data/orders.json          示例订单数据
tests/                    45 个测试
```

## 运行产物

```
logs/<runId>.jsonl                    结构化事件流
workspace/runs/<runId>/SUMMARY.md     人类可读摘要（含审批记录、产物清单）
workspace/runs/<runId>/summary.json   机器可读摘要
workspace/courses/<courseId>/         讲义产物（由 agent 写入）
workspace/releases/<ticketId>.json    发布工单（审批通过后生成）
workspace/outbox/<messageId>.json     邮件队列（审批通过后生成）
```

## 设计取舍

- **指标窗口锚定数据**：以数据中最晚订单为锚点，而不是系统时间。同一份数据在任何一天跑出的数字都一致，复盘才可比较。
- **敏感动作只落本地**：工单和邮件都写到工作区，不接真实发布与投递通道，示例数据不会误伤真实用户。
- **工具与审批分离**：审批是运行时策略，不是工具逻辑。换一套审批策略不需要改工具，也不需要改提示词。
- **失败可见**：运行失败同样写摘要（`status: failed` + 错误原因），不会静默退出。

## 测试

```bash
npm test
```

覆盖：分词与检索排序、指标计算与边界（空数据、非法时间、未知课程）、
工具校验与落盘、Backend 路由与权限、技能解析、长期记忆播种与保留、
审批流的批准/拒绝/默认拒绝三条路径（用 `fakeModel` 驱动真实图，无需网络）。
