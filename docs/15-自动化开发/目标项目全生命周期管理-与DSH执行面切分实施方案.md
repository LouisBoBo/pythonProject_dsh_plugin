# 目标项目全生命周期管理 · 与 DSH 执行面切分实施方案

**版本**：v1.0 · 2026-12-01  
**结论先行**：公司交付拆成两层——**DSH 负责在工作助手内执行全流程开发**；**新开产品/仓负责多目标项目的全生命周期治理**（配置、权限、环境、库、部署策略、监控与台账）。新开仓参考本方案实施；DSH 侧执行面改造以同目录两份 HTML 为准（`企业级 AI 全自动开发平台 · 架构图.html`、`dsh-dev-pipeline生产化改造.html`）。

**产品参考**：本机 RepoPilot（`http://127.0.0.1:8000/`）的「项目室 / 旅程 / 决策台 / 产物页」交互与多项目室模型——只借鉴控制面体验，**不**再造第二套写码引擎。

---

## 一、方案定位与边界

### 1.1 两层职责（写死）

| 层 | 落点 | 做什么 | 不做什么 |
|----|------|--------|----------|
| **执行面** | 现有 DSH / 江西中软工作助手 + `@zhongruan/dsh-dev-pipeline` + `@zhongruan/dsh-cursor-chat` | 需求清洗→PRD→读库→计划→写码→验证→复核→提交→PR→部署动作；门禁挂起；修复循环；checkpoint 回退 | 不充当多项目户口本；不存跨项目权威配置；不做客户项目室主 UI |
| **控制面** | **新开项目**（独立仓或主仓独立应用） | 多目标项目注册与隔离；项目配置；权限；环境/部署/数据库设置；工程画像与门禁策略；需求/验收台账；运行态监控；产物索引；审计导出；通知与配额视图 | 不跑 Cursor Agent 写盘循环；不另起第二套会话 IDE；不默认内嵌 MES 问数 |

```text
控制面（新开仓）                         执行面（DSH）
  项目 A / B / N 户口本                    pipeline 0.2.0 + cursor-chat
  下发 project_profile / 策略 / 密钥句柄  →  全流程开发执行
  ← 回写 run 状态 / 产物引用 / 门禁结果
```

### 1.2 首期范围

- **控制面 MVP**：至少 1 个试点目标项目可完整配置；DSH 能按 `project_id` 拉取画像开跑并回写状态。
- **执行面**：按 HTML 方案将 `dsh-dev-pipeline` 0.1.1 → 0.2.0（P0–P3）；配置在控制面未就绪前可用本机/工程级 json 过渡。
- **明确不做（首期）**：多租户 SaaS 化、组织级 SSO/RBAC 平台化（可后置）、CloudBase 绿建旁路、把 RepoPilot 整页硬嵌进工作助手会话树。

### 1.3 权威文档

| 文档 | 用途 |
|------|------|
| **本文** | 新开仓（控制面）实施规格；双仓契约 |
| `企业级 AI 全自动开发平台 · 架构图.html` | DSH 分层架构与十二步/门禁总图 |
| `dsh-dev-pipeline生产化改造.html` | DSH 逐文件、P0–P4、数据模型与验收用例 |
| `执行面完成功能清单.md` | 执行面逐条完成记录。做完一条并自检通过后，只标记该条 |
| `自动化开发从需求到上线部署.md` | **DEPRECATED** · 历史草案 |

---

## 二、角色与权限（跨两层）

| 角色 | 主要在哪操作 | 权限边界 |
|------|--------------|----------|
| 平台管理员 | 控制面 | 创建项目、分配环境、维护策略模板、查看全量审计 |
| 项目负责人 | 控制面 | 本项目配置、成员、部署/库设置、门禁密度 |
| 业务确认人 | 控制面（决策）+ DSH（门卡片） | 需求确认（G1）、验收（G7）；不可改工具策略 |
| 审查人 | 控制面名单 + DSH 门 | 计划/diff/PR 等高风险门；不可静默改业务数据 |
| 研发执行者 | DSH | 发起/续跑流水线、处理写码确认；受策略引擎拦截 |

原则：Agent / 写码子进程**不持有**生产库口令与部署明文；只拿控制面下发的白名单 env 子集与句柄。

---

## 三、控制面能力域（新开仓必须覆盖）

### 3.1 你已点名（必做）

1. **项目配置**：编码、名称、类型、生命周期阶段（立项/开发/试运行/生产/归档）、负责人、绑定工作区或 Git 远程。
2. **权限管理**：成员、角色（负责人/确认人/审查人/只读）、谁可改部署与库、谁可批准哪几道门。
3. **部署设置**：按环境的命令白名单、健康检查 URL、超时、回滚策略、`env_allowlist`。
4. **数据库设置**：连接句柄（非明文进模型）、schema 变更策略、`data_policy`（keep / replay_migration / manual_only）、`down_migration` 登记。

### 3.2 补全清单（多项目后几乎都会要）

| # | 能力域 | 说明 | MVP |
|---|--------|------|-----|
| 5 | 项目注册与隔离 | `project_id` 主键；项目间资料/凭证/运行态硬隔离 | 必做 |
| 6 | 环境拓扑 | 至少 `dev`；预留 staging/prod；环境级部署与库绑定 | 必做（可先单环境） |
| 7 | 密钥与凭证金库 | 只存引用/加密句柄；下发到 DSH 时再解析到进程白名单 env | 必做 |
| 8 | 工程画像 | 技术栈、`validateCommands`、denylist、改动上限阈值、是否有回归——**权威源在控制面** | 必做 |
| 9 | 门禁与风险策略 | G0–G7 模式（auto/hitl/hard）、L0–L3 定级阈值、审查人角色 | 必做（可先模板） |
| 10 | 需求与验收台账 | `requirements_hash`、AC 列表、确认/验收记录、迭代版本 | 必做 |
| 11 | 运行态监控 | 跨项目看板 + 单项目时间线（当前步骤、卡在哪道门、修复轮次、熔断） | 必做 |
| 12 | 产物与交付索引 | PRD/计划/diff/CI/预览 URL/制品或 ZIP 坐标；不代替 Git | 必做（索引级） |
| 13 | 审计与合规导出 | 按 `project_id` + `run_id` 聚合导出；保留期策略 | 必做（可导出即可） |
| 14 | 通知与工单 | 审核卡片、门超时、熔断工单；配置在此，投递可接企微/飞书 | 可二期 |
| 15 | 配额与成本视图 | 项目级限额展示；对接 `dsh-key-quota`，**不改** `dsh-llm-meter` 冻结口径 | 可二期 |
| 16 | 集成连接器 | Git 远程、CI、镜像仓、对象存储 | 可后置 |
| 17 | 模板与模式库 | 脱敏骨架复用；禁止跨客户带业务数据 | 后置（对齐 pipeline P4） |

### 3.3 明确不放进控制面

- Cursor / `@cursor/sdk` 写盘与沙箱同步  
- 第二套完整聊天 IDE（Monaco Diff、全终端面板等已冻结不做的能力）  
- 默认把 MES/业务问数打进每个项目（除非项目显式配置集成）

---

## 四、多项目硬规则

1. **一切策略以** `project_id` **为键**。DSH 开跑必须携带有效 `project_id`（或可解析的绑定）；禁止「全局默认悄悄落到别的项目」。
2. **凭证按项目隔离**。控制面永不把生产库口令、云密钥明文写入可被模型读取的上下文。
3. **工程级配置权威在控制面**。仓库内 `.dsh/dev-pipeline.json` 仅为投影/缓存；冲突时以控制面 `profile_version` 为准。
4. **并发**：同一 `project_id`（或同一 workspace）同时只允许一个进行中的执行 run；锁与互斥键必须含 `project_id`。
5. **先 1 个试点项目跑通闭环，再铺多项目批量 UI**。试点工程要求：边界清晰、有自动化测试、无客户敏感数据外发风险（例如自研报价/MES 独立台账模块）。

---

## 五、双仓契约（最小可实施接口）

### 5.1 标识

| 字段 | 说明 |
|------|------|
| `project_id` | 控制面主键 |
| `profile_version` | 画像版本；变更后执行面须重新拉取 |
| `run_id` / `epic_id` / `step_id` | 执行面账本；回写与审计贯通键 |
| `protocol_version` | 与 `:18791` / pipeline 协商（见 HTML P0） |

### 5.2 控制面 → DSH：`GET /api/projects/{project_id}/profile`

逻辑载荷（实现可用 REST/内部 RPC，字段语义不变）：

```json
{
  "project_id": "prj_xxx",
  "profile_version": 3,
  "workspace_binding": {
    "type": "local_path_or_git",
    "path": "",
    "git_remote": "",
    "default_branch": "main"
  },
  "stack": ["typescript", "node"],
  "validate_commands": ["npm run test"],
  "gates": {
    "G1": { "mode": "hitl", "reviewer_role": "business_user" },
    "G2": { "mode": "auto", "escalate_on": ["cross_module", "permission"] },
    "G7": { "mode": "hitl", "reviewer_role": "business_user" }
  },
  "risk": {
    "max_changed_files": 20,
    "blocked_paths": [".env", "**/secrets/**"],
    "blocked_actions": ["push_protected_branch", "schema_destructive"]
  },
  "deploy": {
    "environments": [
      {
        "id": "dev",
        "command": "",
        "health_url": "",
        "timeout_ms": 600000,
        "env_allowlist": ["NODE_ENV", "APP_ENV"],
        "snapshot": true
      }
    ]
  },
  "database": {
    "env_id": "dev",
    "credential_ref": "vault:prj_xxx/db/dev",
    "data_policy": "keep",
    "down_migrations": []
  },
  "members": {
    "approvers_g1": ["user_a"],
    "approvers_g7": ["user_a"],
    "reviewers": ["user_b"]
  }
}
```

约束：

- `deploy.command` / `validate_commands` 必须可被执行面 `safeCommand` 校验；非法配置不得下发为可执行。  
- `credential_ref` 仅句柄；DSH 宿主用本机安全存储解析后注入白名单 env。

### 5.3 DSH → 控制面：运行态回写

事件（建议 webhook 或本地桥，至少支持下列类型）：

| 事件 | 时机 | 必带字段 |
|------|------|----------|
| `run.started` | 开跑 | project_id, run_id, profile_version |
| `run.gate_waiting` | 进入 waiting_gate | gate_id, artifact_hash, step_id |
| `run.gate_resolved` | 批准/退回 | gate_id, decision, reviewer_id |
| `run.step_finished` | 步骤终态 | step_id, status, summary |
| `run.artifact_published` | 有可索引产物 | kind, uri_or_path, hash |
| `run.finished` | succeeded/failed/cancelled/frozen | status, human_minutes? |
| `run.incident` | 熔断/工单 | incident_id, reason_code |

控制面据此更新监控看板、台账与审计索引；**不**把聊天原文当权威状态源。

### 5.4 审批闭环

- 门禁凭证绑定 `artifact_hash`（与 HTML 契约 A 一致）：批的是看到的版本；产物变更则批准作废。  
- 业务确认/验收可在控制面决策台完成，经回调驱动 DSH `zr_pipeline_approve` / `accept`；或在 DSH 完成再回写台账——**同一 run 只认一份权威决定**，避免双端各批一次。

---

## 六、端到端主路径（跨两层）

1. 管理员在控制面创建目标项目，填写配置/权限/部署/库/画像。
2. 业务或研发在 DSH 发起「全流程开发」，选择或解析绑定的 `project_id`。
3. Pipeline 拉取 `profile`，跑 S0 准入（锁、协议版本、回归基线）。
4. S2 后 G1：需求确认 → 冻结 `requirements_hash` → 写入控制面台账。
5. S5–S10：执行面写码与交付；策略引擎拦截越权；关键门按项目策略挂起。
6. S11：验收 → 控制面记录 AC；终态与产物索引回写。
7. 异常：修复触顶 / 熔断 → 控制面工单；按 checkpoint 回退在执行面完成并对账。

旅程条可参考 RepoPilot 五段（澄清→评审→执行→审批→交付），但状态机权威仍是 pipeline 的 step/gate + 控制面台账，而不是前端按钮独自推进。

---

## 七、控制面数据模型（MVP 实体）

实现可用任意存储；下列为逻辑实体，便于新开仓建表/建集合。

| 实体 | 关键字段 |
|------|----------|
| `Project` | id, code, name, stage, owner_id, created_at |
| `ProjectMember` | project_id, user_id, roles[] |
| `Environment` | id, project_id, name(dev/staging/prod) |
| `SecretRef` | id, project_id, env_id, kind, vault_uri |
| `ProjectProfile` | project_id, version, stack, validate_commands, gates, risk, deploy, database, frozen_at |
| `RequirementRecord` | project_id, requirements_hash, ac_items[], status, approved_by, approved_at |
| `AcceptanceRecord` | project_id, run_id, checks[], verdict, accepted_by, accepted_at |
| `RunIndex` | project_id, run_id, status, current_step, gate_id, updated_at |
| `ArtifactIndex` | project_id, run_id, kind, ref, content_hash |
| `AuditExportCursor` | project_id, last_seq, exported_at |

执行面本地仍保留 `~/.dsh/dev-pipeline/runs|epics|events`；控制面 `RunIndex` 是投影，以回写为准做监控，不以控制面覆盖执行面账本细节。

---

## 八、分阶段实施

### 阶段 A · 契约与试点骨架（控制面 1–2 周量级）

- 项目 CRUD、成员角色、单环境、画像 JSON、密钥句柄占位。  
- `GET profile` + 回写接收端（可先文件/SQLite）。  
- 选定 1 个试点项目，手填完整画像。  
- **出口**：DSH 能凭 `project_id` 读到画像（可先 mock 适配器）。

### 阶段 B · DSH 执行面 P0–P1（与 HTML 对齐）

- 策略引擎、审计链、跨进程锁、`run_id` 贯通、门禁与 S11。  
- 配置读取顺序改为：控制面 profile（若绑定）→ 工程级 json → 宿主默认。  
- **出口**：绑定试点项目跑通「开跑→至少一道门真挂起→回写可见」。

### 阶段 C · 监控与台账（控制面）

- 跨项目看板、单项目时间线、需求/验收台账、产物索引、审计导出。  
- **出口**：管理员不打开 DSH 也能看到项目跑到哪、卡在哪道门。

### 阶段 D · 加固与多项目

- 多环境、通知工单、配额视图、连接器；执行面 P2–P3（checkpoint 真回退、CI 硬门）。  
- **出口**：≥2 个项目隔离正确；越权成功 0；至少 1 次按 checkpoint 回退演练。

---

## 九、与 DSH HTML 方案的分工（避免双轨）

| 主题 | 在哪落地 |
|------|----------|
| 十二步、G0–G7、policy/audit/checkpoint 代码 | `plugins/dsh-dev-pipeline`（HTML）；完成情况见 `执行面完成功能清单.md` |
| `run_id` / `protocol_version` 与 `:18791` | pipeline + `dsh-cursor-chat`（HTML P0） |
| 项目户口、多项目配置 UI、画像权威、监控台 | **新开仓（本文）** |
| 用量限额展示 | 控制面视图 + `dsh-key-quota` |
| 主仓 4 条高危 | 主仓前置，优先于「敢让业务用」 |

配置迁移策略：HTML 中的宿主级/工程级 json **继续作为过渡与断连兜底**；控制面就绪后工程 json 改为「只读投影或仅允许收紧覆盖」，并在画像中记录 `profile_version`。

---

## 十、验收标准（控制面 + 联调）

以下全部满足，方可认为「新开仓 MVP + DSH 联调」可试点：

1. 可创建 ≥1 个目标项目，并完整保存配置、权限、部署、数据库句柄、工程画像。
2. DSH 开跑必须带 `project_id`；错误/缺失时拒绝开跑，不落到默认项目。
3. 修改控制面门禁策略（如 G1=hitl）后，新 run 行为立即符合画像（或明确要求升 `profile_version` 后生效）。
4. 至少一道门挂起时，控制面监控可见 `waiting_gate` + `artifact_hash` 摘要。
5. 需求确认与验收记录可在控制面台账查到，且与执行面 `requirements_hash` 一致。
6. 两项目密钥与运行态互不可见（抽检）。
7. 审计可按 `project_id` 导出并关联到 `run_id`。
8. 执行面四类攻击拦截、门禁哈希绑定等仍以 HTML 第 13 章清单为准，不因联调放松。

---

## 十一、风险与依赖

| 风险 | 处置 |
|------|------|
| 控制面与执行面双端审批打架 | 单 run 单权威决定；一端批准后另一端只读展示 |
| 画像与仓库 json 漂移 | `profile_version` + 开跑校验；冲突则拒绝或强制以控制面为准 |
| 过早做多项目 UI | 先单项目闭环；隔离模型先写对 |
| 密钥进模型 | 金库句柄 + 主仓高危前置；库口令禁止进上下文 |
| 「全自动」预期 | 口径为受控自动化；KPI 用首次验收通过率、返工轮次、越权成功数、`human_minutes` |
| 与废止 md 混淆 | 文档目录以本文 + 两份 HTML 为准；旧 md 标 DEPRECATED |

---

## 十二、新开仓建议目录（参考）

```text
<new-repo>/
  README.md                 # 指向本文为产品规格
  docs/
    01-overview.md          # 可摘抄本文一～二章
    02-api-profile.md       # profile 与回写 API
    03-data-model.md        # 实体与迁移
  apps/web/                 # 多项目治理台 UI
  services/api/             # profile / webhook / 台账
  packages/contract/        # 与 DSH 共用的 JSON Schema（可选发布到私服）
```

DSH 侧适配器建议落点（实施时再改代码，本文只定名）：

- `plugins/dsh-dev-pipeline`：`loadConfig` 增加「若绑定 project_id 则拉 profile」  
- 回写：pipeline `appendEvent` / run 终态钩子 → 控制面  
- **禁止**在插件「推送配置」页让业务填 MES/LLM/库口令；业务连接与密钥以控制面 + WorkBuddy 系统配置规则为准

---

## 十三、实施口令约定（对齐仓库规则）

- 默认只改文档/仓库；**不**自动同步本机 Profile、**不**自动 pack/upload 上架。  
- 本机验证、上架须用户明确口令。  
- 用量统计认 `dsh-key-quota`；不改 `dsh-llm-meter` 冻结口径。

---

**核心提醒**：新开仓的价值是把「多个目标项目」的配置、权限、环境与监控收口；DSH 的价值是把「一次开发」跑成可审计、可门禁、可回退的执行。两边用 `project_id` + `profile_version` + `run_id` 钉死，不要合成一个巨型插件，也不要做成互不相通的两套执行引擎。
