# 鼎泰 · AI 设备分析助手：可行性实施方案

> **状态**：P0 + 四亮点（2026-12-11 · v0.1.6）  
> **需求主轴（写死）**：接入设备**实时采集** → **健康诊断** → **故障根因智能研判** → **预测性维护** → **降低非计划停机产能损失**。  
> **产品亮点（相对 MES 查表）**：① 领导决策简报「今日该拍什么」；② 有证据的根因排序+置信度；③ 预测维护窗口（该不该提前）；④ 对话参谋 `zr_device_brief`。  
> **真源**：本插件**仅服务龙南鼎泰**；`~/.dsh/workbuddy-mes.yaml` 的 `mes.*` → 鼎泰 MES **只读**适配；`device_assist.*` 可选优先；`forceMock` 可回退演示。禁止写回工单/状态。  
> **已拍板（对话）**：① 采集数据来自 **API**（开发期 **MES/ERP Mock**，严谨可对账）；② 侧栏点击打开 **类似 dsh-esc 的面板**，以**看板**展示；③ **对话中**回复用户，并可 **出报告**；④ 旧包 `dsh-device-alarm` 已下线，**不迁移、不并存**；⑤ **隔离实施**，不改其它插件。  
> **落点**：本仓库 Bundle `@zhongruan/dsh-device-assist`（目录 `plugins/dsh-device-assist/`）  
> **交付形态**：优先上架 **江西鼎泰** 插件市场（`dsh-plugins-jxdt`）；公司插件市场安装；MES 账号在共用壳「系统设置 → 设备MES」（随本插件安装出现）  
> **产品一句话**：接入设备实时采集 API，侧栏看板做健康诊断，对话里做根因研判并生成报告，落到预测性维护，降低非计划停机损失。

---

## 0. 这是什么、不是什么

| 是 | 不是 |
|----|------|
| 独立可安装的 DSH 插件：侧栏看板 + 对话取数/研判/出报告 | 改 WorkBuddy 引擎、产品壳、其它插件源码 |
| 设备健康看板（列表 / 详情 / 告警 / 诊断结论） | 另造一套聊天会话树；不新开 Electron 窗 |
| 基于 **证据**（API 返回的点位/告警/工况）的 LLM 分析与 Markdown 报告 | P0 就上复杂预测模型 / 自研时序训练平台 |
| 鼎泰现场设备分析入口 | 复活或兼容已删除的 `dsh-device-alarm` |

一句话原理：

> **看板负责看状态，对话负责问原因；报告是对话与看板共用的结构化出口。** 所有结论必须能追溯到 API 证据，禁止空口编造。

---

## 1. 硬约束

| # | 约束 | 本方案如何满足 |
| --- | --- | --- |
| 1 | **MES 跟插件走** | 系统设置 `settings.section`「设备MES」→ 写入 `~/.dsh/workbuddy-mes.yaml`；未安装本插件则无此页；禁止在「推送配置」/插件 `config.json` 再要密钥 |
| 2 | **不动引擎与其它插件** | 新目录 `plugins/dsh-device-assist/`；工具前缀 `zr_device_`；侧栏 panel id `device-assist`；本机端口 **18794** |
| 3 | **界面交给 DSH 原生壳** | 对标 `dsh-esc`：`sidebar.panellist` + 回退 `sidebar.footer.action`；面板内看板 UI；对话仍用宿主会话 |
| 4 | **独立市场可装** | `dsh.bundle` + `dshMarket.zh/en`；发版走 `pack.sh` / `upload.sh`；**默认只改仓库**，本机同步与上架须用户明确口令 |
| 5 | **契约字段权威** | 设备 id、报告 id、诊断状态只认结构化字段；禁止用用户正文正则猜「取消诊断」「生成报告」当控制流 |
| 6 | **计量口径冻结** | 不改 `dsh-llm-meter`；分析优先走宿主可计量路径或按 ESC 惯例记账，**禁止**为方便另造合计公式 |
| 7 | **终态干净** | 报告已 `succeeded` / `failed` 后禁止再改写业务结论；取消只封进行中任务 |

---

## 2. 目标体验

### 2.1 用户路径

```text
设置 → 插件市场（鼎泰）→ 安装「AI 设备分析助手」
  → 左侧栏出现入口（与专家·技能·连接器等同级）
  → 点击：打开大面板（esc 同款交互），默认「健康看板」

看板主路径
  总览：设备卡片（健康分 / 状态色 / 最近告警）
  → 点设备：详情（实时/近实时点位、告警时间线、简易趋势）
  → 「一键诊断」：拉 API 窗口数据 → LLM → 面板内展示结论摘要
  → 「生成报告」或对话里要报告：落 Markdown（可复制；P1 可落本机目录）

对话主路径
  用户：「3 号贴片机最近振动异常是什么原因？」
  → 模型调 zr_device_* 工具取 API 证据 → 基于证据回复
  → 「出一份诊断报告」→ 结构化报告（摘要 / 证据 / 根因 / 建议 / 风险）
```

### 2.2 验收剧本（P0）

**剧本 A · 看板可见**

1. 侧栏打开面板，总览至少列出 Mock 或真实 API 返回的 ≥2 台设备。  
2. 健康状态有明确色标（正常 / 关注 / 异常 / 离线）。  
3. 点进一台设备可见点位或告警列表（允许近实时轮询，不必真 WebSocket）。

**剧本 B · 对话有据**

1. 用户问某设备异常原因；回复中含可核对的点位/告警摘要（来自工具结果）。  
2. API 未配置或失败时：明确失败码与「请到系统设置 → 设备MES 填写」，**不编造**曲线与根因。

**剧本 C · 出报告**

1. 看板或对话触发「生成报告」→ 得到固定章节的 Markdown。  
2. 报告含：设备标识、时间窗、证据列表、健康结论、可能根因（有序）、建议动作、数据缺口说明。

---

## 3. 产品信息架构（侧栏面板）

对标 `dsh-esc` 的「一个入口、多页签」，本插件页签建议：

| 页签 | P0 | 内容 |
|------|----|------|
| **健康看板** | 必做 | 设备卡片墙、筛选（产线/状态）、刷新 |
| **设备详情** | 必做 | 由卡片进入；点位、告警、最近诊断摘要；操作：诊断 / 出报告 /「带到对话」 |
| **告警** | 必做 | 未关闭/近期告警列表，可跳详情 |
| **报告** | 必做 | 本机已生成报告列表；预览 / 复制 |
| **设置** | 必做 | 壳内「系统设置 → 设备MES」录入连接；侧栏设置页只调端口/轮询/forceMock |

不做（本阶段）：3D 厂区图、大屏投屏、工单系统写回（P2 再议）。

「带到对话」：把当前设备 id + 时间窗写成对话草稿（复用 ESC `tryFillComposer` 思路），方便用户接着问。

---

## 4. 架构

```text
┌─────────────────────────────────────────────────────────┐
│  DSH 安装版客户端                                        │
│  侧栏 panel「AI设备分析助手」 ← client.js（看板 UI）      │
│  宿主对话 ← system/tools 注入（zr_device_*）               │
└───────────────┬─────────────────────┬───────────────────┘
                │ harness / HTTP        │ defineTool
                ▼                       ▼
        本机薄服务 :18794          Cordis 插件 index
                │                       │
                ├─ 设备缓存 / 轮询编排    ├─ 诊断编排
                ├─ 报告落盘             ├─ 报告生成
                └─ 读 WorkBuddy 配置    └─ LLM（WB deepseek.*）
                │
                ▼
        鼎泰设备采集 API（HTTPS）
        （设备列表 / 点位 / 告警 / 可选历史窗）
```

### 4.1 模块拆分（仓库文件职责）

```text
plugins/dsh-device-assist/
  package.json              # dsh.bundle / dshMarket / client.inject
  cordis.patch.yml
  src/
    index.ts                # 注册工具 + harness + 启停服务
    server.ts               # 本机 HTTP：看板 API、健康检查
    client.js               # 侧栏面板看板（对标 esc）
    config.ts               # 端口等本地调度；合并 WB 只读凭证
    workbuddy_config.ts     # 复用 automations/esc 读法
    adapters/device_api.ts  # 采集 API 适配（含 mock）
    diagnose.ts             # 健康分规则 + 诊断编排
    report.ts               # 报告模板与落盘
    llm.ts                  # 调模型（证据进 prompt，禁止无据结论）
    store.ts                # 本机报告索引、面板偏好
    util.ts                 # PLUGIN_VERSION / DEFAULT_PORT=18794
  assets/
    prompts/diagnose.md     # 诊断系统提示（证据优先）
    prompts/report.md       # 报告章节约束
```

### 4.2 与 ESC / 自动化的关系

| 能力 | 归属 | 关系 |
|------|------|------|
| 专家·技能·连接器 | `dsh-esc` | **并存**；设备助手不注入 ESC 专家，不抢场景卡 |
| MES OEE/良率 | ESC / automations | P1 可选：诊断时附加 MES 上下文；P0 可不接 |
| 用量统计 | `dsh-key-quota` | 不改；若走 `llm/stream` 则自然纳入 |
| 已删 device-alarm | — | 无迁移 |

---

## 5. 采集 API 约定（适配层）

现场真实路径/字段以鼎泰接口文档为准；插件内先定 **适配器契约**，用 Mock 跑通 UI 与对话。

### 5.1 逻辑接口（P0）

| 能力 | 逻辑方法 | 说明 |
|------|----------|------|
| 设备列表 | `listDevices()` | id、名称、产线、在线状态 |
| 健康快照 | `getHealth(deviceId)` | 健康分或状态枚举、更新时间 |
| 点位 | `getTelemetry(deviceId, window)` | 关键测点最新值 / 短窗序列 |
| 告警 | `listAlarms(deviceId?, since)` | 级别、码、文案、起止时间 |
| （可选）历史 | `getHistory(deviceId, metric, from, to)` | P0 可用短窗 telemetry 代替 |

### 5.2 配置与真源优先级（P0 已接通）

MES 在共用壳「系统设置 → 设备MES」填写（插件 `settings.section`，装了才有），落盘 `~/.dsh/workbuddy-mes.yaml`。插件运行时只读，禁止把密钥写进 `config.json`。

```yaml
mes:
  base_url: "http://192.168.20.236:6680"   # 龙南鼎泰 MES
  username: "xxc"
  password: "***"
  enterprise_code: "100"
  # 或 token: "..." 跳过登录

# 可选：专用采集网关（优先于 mes）
device_assist:
  base_url: "https://<鼎泰采集API>"
  token: ""
```

**解析顺序**：`forceMock=true` → Mock；否则 `device_assist.base_url` → 采集 API；否则 `mes.base_url` → MES/ERP；否则 Mock。

**MES 只读硬规则（强制，抓包/联调前即生效）**：本插件对 MES **只有读权限、没有写权限**。HTTP 层仅允许 `GET`/`HEAD`；唯一例外为登录换 Token。禁止 PUT/PATCH/DELETE 及一切业务写回（工单、状态、设备改写）。代码门禁：`mes_http.assertMesHttpAllowed` / `MES_READ_ONLY`。

**龙南鼎泰生产 MES 抓包（2026-12-11）**：详见同目录 [`龙南鼎泰MES-设备相关接口抓包文档.md`](./龙南鼎泰MES-设备相关接口抓包文档.md)。Base `http://192.168.20.236:6680`；登录 `POST /api/SYS/User/userLogin`；台账走 `/api/md/formdata/Page`；维修/保养 `GET /api/eam/*`；**近实时状态**优先 `GET /api/cnc/Report/GetDeviceStatusBySp3`（成型 `WN=CX`、钻孔 `WN=ZK`）。与下文「公司 MES `/api/equipment`」路径不同，鼎泰环境以抓包文档为准。

**MES 已映射只读路径**（对齐公司 MES API / WorkBuddy mes_analyzer；公司演示源）：

| 用途 | 路径 |
|------|------|
| 台账 | `GET /api/equipment`（回退 `/api/device/list`） |
| 综合 OEE | `GET /api/device/oee` |
| 单台 OEE/稼动/停机 | `GET /api/reports/equipment-metrics?equipment_id=` |
| 利用率趋势 | `GET /api/device/utilization` |
| 维修（作严重告警） | `GET /api/equipment-repairs` |
| 保养预警 | `GET /api/equipment-maintenance/alerts` |

纪律：无 SCADA 工艺测点时**不编造**振动/炉温；无产能损失单价时 `lossYuan=0` 并在公式注明。

### 5.3 新鲜度

- 看板：默认 15～30s 轮询列表+告警（本地可调）；详情页打开时加快点位刷新。  
- P0 **不强制** WebSocket；API 若后续提供推送，再加订阅也不改看板契约。

---

## 6. 健康诊断与报告

### 6.1 健康分（规则优先，P0）

- 输入：在线状态、告警级别计数、关键点位是否超阈（阈可来自 API 或本地默认表）。  
- 输出：`score` 0–100 + `level`: `ok | watch | alarm | offline`。  
- **不在 P0** 训练预测模型；「预测性维护」在报告「建议」里用趋势措辞即可（如连续超阈天数），并标注数据依据。

### 6.2 对话工具（P0）

| 工具名 | 作用 |
|--------|------|
| `zr_device_list` | 列设备与健康摘要 |
| `zr_device_telemetry` | 取点位/短窗 |
| `zr_device_alarms` | 取告警 |
| `zr_device_diagnose` | 编排：取证 → LLM → 结构化诊断 JSON |
| `zr_device_report` | 基于诊断或指定时间窗生成 Markdown 报告并落盘 |

控制流只认工具参数里的 `deviceId` / `window` / `reportId`，不扫用户原文。

### 6.3 报告结构（冻结）

```markdown
# 设备诊断报告
- 设备 / 时间窗 / 生成时间
## 结论摘要
## 证据
## 健康状态
## 可能根因（按可能性排序）
## 建议动作
## 数据缺口与风险
```

落盘：本机插件数据目录 `reports/<id>.md` + `index.json`；面板「报告」页只读列表。

### 6.4 LLM 纪律

- Prompt 写死：**无工具证据不得给出具体根因或数值**。  
- 输出优先 JSON（诊断）再渲染；报告允许 Markdown 但章节齐全。  
- 失败：`error.code` ∈ `not_configured | api_error | llm_error | cancelled`。

---

## 7. 分阶段

| 阶段 | 目标 | 交付 |
|------|------|------|
| **P0** | 可装可演示 | 侧栏看板（列表/详情/告警/报告/设置）+ Mock/真 API 适配 + 对话五工具 + 诊断与报告 |
| **P1** | 现场可用 | 真 API 认证联调、阈值可配、报告导出/复制体验、可选 MES 上下文、轮询与错误态打磨 |
| **P2** | 预测维护 | 趋势预警规则、维护建议工单联动（若有 API）、推送（企微等走 WB 已有配置） |

---

## 8. 实施任务清单（确认方案后开工）

1. **脚手架**：按 `dsh-esc` 复制精简 `package.json` / `cordis.patch.yml` / `client` inject / `tsc` 构建。  
2. **配置与端口**：`workbuddy_config` + `DEFAULT_PORT=18794`；设置页只读。  
3. **device_api 适配 + Mock**：先 mock 喂饱看板。  
4. **server + harness**：`/api/overview`、`/api/device/:id`、`/api/alarms`、`/api/reports`。  
5. **client 看板 UI**：页签与卡片、详情、带到对话。  
6. **工具 + diagnose + report + llm**。  
7. **自测脚本**：mock 下 list → diagnose → report。  
8. **本机验收**（用户允许同步 Profile 后）→ 再等口令上架鼎泰市场。

---

## 9. 开口结论（2026-12-11）

1. **采集 / MES**：Mock 可演示；真源优先 `device_assist.base_url`，否则 WorkBuddy `mes.*`（台账/OEE/维修/保养）。  
2. **插件显示名**：AI 设备分析助手。  
3. **包名**：`@zhongruan/dsh-device-assist`（`plugins/dsh-device-assist/`）。  
4. **P0 数据**：Mock + MES/ERP 映射均企业级可对账；不改其它插件。

---

## 10. 风险与边界

| 风险 | 应对 |
|------|------|
| API 字段迟迟不定 | 适配器契约 + Mock；字段映射一处改 |
| 看板做成「假大屏」难维护 | 页签少、卡片+详情，交互跟 ESC 同套路 |
| 模型编造根因 | 工具证据强制进 prompt；无数据明确说缺口 |
| 与 ESC 用户心智混淆 | 侧栏独立入口；文案强调「设备健康 / 诊断报告」 |
| 未上架就催更新 | 遵守发版闸门：先仓库 → 允许时本机 → 口令后 jxdt 上架 |

---

## 11. 结论

**可行。** 推荐以 `dsh-esc` 为壳（侧栏大面板），以设备采集 API 为唯一 P0 数据源，看板看健康、对话做研判与报告，预测性维护放 P2。确认 §9 开口后即可按 §8 开工。
