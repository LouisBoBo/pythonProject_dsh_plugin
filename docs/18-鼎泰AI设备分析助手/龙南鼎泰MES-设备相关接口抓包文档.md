# 龙南鼎泰 MES — 设备相关接口抓包文档

> **抓包时间**：2026-12-11  
> **系统**：龙南鼎泰电子制造运营管理平台（中软运营管理平台 8.0）  
> **Base URL**：`http://192.168.20.236:6680`  
> **抓包范围**：仅设备管理 / 设备联网相关只读接口（台账、状态、稼动、报警、维修、点检、保养）  
> **纪律**：对接侧 **只有读权限、没有写权限**。禁止调用新增/删除/编辑/确认/派工/关闭/保存类接口。本仓库插件 `dsh-device-assist`（≥0.1.8）已按本文植入鼎泰只读适配；门禁 `MES_READ_ONLY` / `assertMesHttpAllowed`（查询类 POST 白名单：登录、form Info/Page、报表 Detail/Page）。

---

## 1. 鉴权（登录仅用于换 Token）

### 1.1 登录

| 项 | 值 |
|----|----|
| 方法 | `POST` |
| 路径 | `/api/SYS/User/userLogin` |
| Content-Type | `application/json` |

**请求体（浏览器实测）**：

```json
{
  "Enterprise": "100",
  "UserName": "<账号>",
  "Password": "<前端加密后的密文，非明文>",
  "LoginType": "",
  "Code": ""
}
```

说明：

- `Enterprise` 实测为 `"100"`（企业编码，不是中文名）。
- `Password` 由前端加密后再提交（抓包见短十六进制密文），**不要**假设与公司另一套 `/api/auth/login` JWT 表单相同。
- 本接口仅用于取会话；业务对接应优先使用已配置的 Token，避免频繁登录。

**成功响应要点**（`data.Success === true`）：

- 用户资料在 `data.Datas`（含 `CUSER_NAME`、`CDISPLAY_NAME` 等）。
- 浏览器随后写入 `localStorage`：`token` / `accessToken`（JWT Bearer）、`cimomRequestHeaders`、`loginEnterprise` 等。

### 1.2 后续请求头（必带）

| Header | 示例 / 说明 |
|--------|-------------|
| `Authorization` | `Bearer <JWT>` |
| `Accept` | `currentusername$$<用户>_-enterprisecode$$0_-OrgCode$$0_-instanceid$$1000800` |
| `language` | `zh` |
| `instanceid` | `1000800` |
| `Content-Type` | `application/json`（POST 时） |

Cookie 可见 `Refreshtoken=...`（刷新用）；只读对接以 Bearer 为主即可。

### 1.3 菜单权限（只读）

| 方法 | 路径 |
|------|------|
| `GET` | `/api/sys/user/GetModulesByUser?username=<用户>&systemtype=WEB` |

用于发现「设备管理」「设备联网」下菜单与 `formName` / 路由，不改数据。

---

## 2. 通用响应壳

多数接口外层类似：

```json
{
  "data": {
    "Success": true,
    "Content": "",
    "code": "0",
    "msg": "",
    "Data": null,
    "Datas": [],
    "TotalRows": 0
  },
  "code": 200,
  "success": true,
  "serverDatetime": "2026-12-11 ..."
}
```

约定：

- 业务成败看 **`data.Success`**，不要只看 HTTP 200。
- 列表数据多在 **`data.Datas`**；分页总数在 **`data.TotalRows`**（表单引擎分页接口）。

---

## 3. 表单引擎（设备台账 / 状态 / 稼动 / 故障代码）

设备相关「单表页面」走 formsetting 微应用，底层为元数据表单引擎。

### 3.1 取表结构

| 项 | 值 |
|----|----|
| 方法 | `POST`（语义：查询元数据，**只读**） |
| 路径 | `/api/md/form/Info` |
| Body | `{ "Pid": "<formName>" }` |

`Pid` = 菜单里的 `formName`（长数字串）。

### 3.2 分页查数据

| 项 | 值 |
|----|----|
| 方法 | `POST`（语义：条件查询，**只读**） |
| 路径 | `/api/md/formdata/Page` |
| Body | `{ "Pid": "<formName>", "PageIndex": 1, "PageSize": 20 }` |

注意：

- 仅传 `{ Pid }` 可能 `Success=true` 但 `Datas=[]`；**务必带 `PageIndex` / `PageSize`**。
- `稼动率查询` 表 `TotalRows` 可达 **百万级**，必须按日期/设备过滤与小页拉取，禁止全表扫。

### 3.3 已核实的设备相关 Form

| 业务 | 菜单路径 | formName (Pid) | 物理表 | 抓包 TotalRows（约） |
|------|----------|----------------|--------|----------------------|
| 设备台账 | `/formsetting/viewdetail?formName=466217387008070` | `466217387008070` | `TB_Equipment` | 500 |
| 设备状态信息 | `...formName=234684509884486` | `234684509884486` | `TBL_EAP_DC_STATUS` | 1（样例环境偏少） |
| 稼动率查询 | `...formName=234748346933318` | `234748346933318` | `TBL_EAP_OEE` | 7776605 |
| 故障代码 | `...formName=99628874530886` | `99628874530886` | `TBL_EAM_ERROR_CODE` | 6 |

`Info` 返回中 `MainTable.TableHeader.IS_READONLY: true`（表单只读标记）；**仍禁止**调用同模块的 Delete/Save/ChangeSeq 等写接口。

### 3.4 设备台账字段（TB_Equipment，节选）

| 字段 | 含义（界面） |
|------|----------------|
| `Guid` | 主键 |
| `ENo` | 设备编号 |
| `EName` | 设备名称 |
| `DeptNo` | 部门/车间名 |
| `DeptId` | 部门 ID |
| `Standards` | 品牌规格 |
| `IP` / `Port` | 联网地址 |
| `WorkStatus` | 工作状态 |
| `GroupNo` / `StatusGroupNo` | 分组 |
| `CrTime` / `LastUpTime` | 创建/更新时间 |

样例行：`ENo=88.397.000006/1-DT-YH-001`，`EName=1#压合棕化线`，`DeptNo=压合车间`。

### 3.5 稼动率字段（TBL_EAP_OEE，节选）

| 字段 | 含义（推断自字段名/样例） |
|------|---------------------------|
| `CMACHINE_NAME` | 设备编码/名 |
| `CDEVICE_ID` | 设备 GUID |
| `CDATE` / `CYEAR`/`CMONTH`/`CDAY`/`CHOUR` | 时间粒度 |
| `CSHIFT_NO` | 班次 |
| `CWORK` / `CSTOP` / `CWAIT` / `CIDLE` / `COFFLINE` / `CALARM` / `CERROR` | 各状态秒数等 |
| `CTOTAL` | 周期总秒（样例 3600） |
| `CSTANDARD_OEE` | 标准 OEE（样例 0.8） |

样例：`CMACHINE_NAME=88.397.000006/1-DRL053`，`CWORK=2873`，`CSTOP=727`，`CTOTAL=3600`。

### 3.6 设备状态字段（TBL_EAP_DC_STATUS，节选）

| 字段 | 样例/含义 |
|------|-----------|
| `CMACHINE_NAME` | `A101` |
| `CSTATUS` / `CREAL_STATUS` | `运行` |
| `CREMARK` | `麦逊电测机` |
| `COEE` / `CQTY` / `CPROGRESS` | 可能为空，视采集 |

### 3.7 故障代码字段（TBL_EAM_ERROR_CODE / EAM 接口）

| 字段 | 含义 |
|------|------|
| `CERROR_CODE` | 故障代码（如 `DQGZ`） |
| `CERROR_NAME` | 名称（电气故障/机械故障…） |
| `CERROR_DESC` | 描述 |
| `CERROR_TYPE` / `CERROR_LEVEL` | 类型/级别 |

---

## 4. 报表引擎（设备报警等）

| 用途 | 方法 | 路径 | Body |
|------|------|------|------|
| 报表定义 | `POST` | `/api/MD/ReportDesigner/Detail` | `{ "Pid": "<reportFormName>" }` |
| 报表分页数据 | `POST` | `/api/MD/ReportDesigner/Page` | `{ "Pid": "...", "PageIndex": 1, "PageSize": 20 }` |
| 数据集 | `POST` | `/api/MD/DataSet/GetListByDataSetId` | 以 Detail 内数据集 ID 为准 |

已打开页面：

- **设备报警信息**：`/formsetting/viewreport?formName=234732379861061`  
  界面列：设备编码、报警编码、报警信息、产品型号、批次号、日期、报警开始/结束时间。

同类停机/点检报表 formName（菜单）：钻机停机分析 `120800463560773`、成型停机分析 `122976341073989` 等，调用方式同上。

---

## 5. EAM 专用只读接口（维修 / 保养）— 推荐优先对接

这些是 **HTTP GET**，语义清晰，适合设备助手映射（告警/工单/待保养）。

### 5.1 维修

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/eam/Report/GetWorkShop?condition=` | 车间字典；`Datas[]` 含 `CID/Code/Name` |
| `GET` | `/api/eam/Repair/GetRepairStatus` | 维修状态字典（待派工等） |
| `GET` | `/api/eam/Repair/GetErrorCode` | 故障类型列表 |
| `GET` | `/api/eam/Repair/GetRepairDatas?condition=&startTime=&endTime=&errorCode=&workshop=&Status=&pageIndex=1&pageSize=10` | 维修单列表 |

`GetRepairDatas` 行字段（节选）：

| 字段 | 含义 |
|------|------|
| `CREPAIR_CODE` | 报修单号 |
| `CWC_NO` / `CWC_NAME` | 设备编码 / 名称 |
| `CERROR_CODE` / `CERROR_NAME` | 故障类型 |
| `CSTATUS` / `CSTATUS_NAME` | 状态码 / 中文（如待派工） |
| `CAPPLY_DATE` / `CAPPLY_MAN_NAME` | 报修时间 / 报修人 |
| `CIS_URGENT_ZH` / `CIS_PRODUCT_ZH` | 是否紧急 / 是否影响生产 |
| `CSTART_REPAIR_DATE` / `CEND_REPAIR_DATE` | 维修起止 |
| `CREPAIR_DESC` | 维修说明 |

页面入口：`/appUddtData/Maintenancequery`（维修查询）。**不要**点派工/关闭等操作按钮。

### 5.2 保养（待保养）

| 方法 | 路径 |
|------|------|
| `GET` | `/api/eam/Maintain/GetWaitingTasks?templateName=&parentWcNo=&condition=&datapart=&pageIndex=1&pageSize=100&templateType=` |
| `GET` | `/api/eam/Maintain/GetWcData?number=20` |
| `GET` | `/api/eam/Maintain/GetDateParts` |
| `GET` | `/api/SYS/Dictionary/GetByParentCode?parentCode=EAM_MAINTAIN_TYPE` |

页面：`/DigitalForm/PendingNewMaintainTask`。界面有「不执行保养 / 任务时间变更」等写操作入口——**抓包与对接一律禁止点击/调用**。

---

## 6. 点检（待检任务）

页面：`/appUddtData/inspectionWaitingCheck`

| 方法 | 路径 |
|------|------|
| `GET` | `/api/DT/Common/GetOrgData?CUSER_NAME=<用户>` |
| `GET` | `/api/DT/Common/GetWcData?CUSER_NAME=<用户>&number=20` |
| `GET` | `/api/dt/Report/GetWaitingTasks?templateName=&parentWcNo=&condition=&pageIndex=1&pageSize=10&startTime=&endTime=&templateType=` |

同样存在「不执行维护 / 任务时间变更」写入口——只读对接忽略。

---

## 7. 与设备助手映射建议（只读）

| 助手能力 | 优先数据源 |
|----------|------------|
| 设备列表 | `POST /api/md/formdata/Page` + Pid=`466217387008070`（`ENo`/`EName`/`DeptNo`） |
| 健康/稼动 | Pid=`234748346933318`（`TBL_EAP_OEE`）+ 严格分页与时间窗 |
| 实时状态（成型/钻机联机） | **优先** `GET /api/cnc/Report/GetDeviceStatusBySp3`（`type=MONITOR`，`WN=CX|ZK`） |
| 单机近实时轨迹 | 同上 `type=EAP_RECORD` + `DN=<设备编码>`（约分钟级） |
| 厂级稼动汇总 | 同上 `type=WHOLE`；或 `GetOeeReport` / `GetDrillOeeMachine` / `GetCncOeeMachine` |
| 严重告警/维修 | `GET /api/eam/Repair/GetRepairDatas` |
| 保养窗口 | `GET /api/eam/Maintain/GetWaitingTasks` |
| 点检欠账 | `GET /api/dt/Report/GetWaitingTasks` |
| 报警明细 | `POST /api/MD/ReportDesigner/Page` + Pid=`234732379861061`；联机报警分析报表可作补充 |
| 通用表单状态表 | Pid=`234684509884486`（覆盖面窄，仅作补充） |

> 公司内部另一套 `/api/equipment`、`/api/device/oee` **不是**本鼎泰环境路径；本环境以本文为准。  
> **第二轮结论**：MES **有**联机实时/近实时状态接口（CNC），并非缺失；第一轮未抓到是覆盖范围问题。

---

## 8. 明确禁止（写权限）

以下仅列常见写入口，**全部禁止**（无论 HTTP 动词）：

- 表单引擎：`/api/md/form/Delete`、Save/Update、`formdata/ChangeSeq`、带 `iisAdd/iisEdit/iisDel` 的提交  
- 页面按钮：新增、删除、编辑、保存、派工、关闭、确认、不执行保养/点检、任务时间变更  
- 任意上传/导入/同步写回  

允许的非 GET：仅 **登录换 Token**，以及表单/报表引擎中 **语义为查询** 的 `Info` / `Page` / `Detail`（对接实现仍须走白名单，禁止开放通用 POST）。

---

## 9. 第二轮补抓：联机实时状态（CNC / 设备联网报表）

> **抓包时间**：2026-12-11 第二轮  
> **纪律**：仅打开监控/报表页、点「刷新」「查看详情」；未点新增/编辑/导出写回类操作。  
> **结论（相对第一轮）**：此前「像缺实时采集」主要是 **没抓到联机页**；本轮证实 MES **已有**可用的近实时状态与稼动接口。

### 9.1 设备实时状态总览（核心）

| 项 | 值 |
|----|----|
| 方法 | `GET` |
| 路径 | `/api/cnc/Report/GetDeviceStatusBySp3` |
| 页面 | 成型状态监控 `/applndtData/MachineStatus`；钻机状态监控 `/applndtData/DrillingStatus` |

**Query**

| 参数 | 含义 |
|------|------|
| `type` | `MONITOR` 台账列表；`WHOLE` 车间汇总 KPI；`EAP_RECORD` 单机历史轨迹 |
| `condition` | 分号分隔键值，见下 |

`condition` 常用键：

| 键 | 含义 | 示例 |
|----|------|------|
| `PI` | 页码 | `1` |
| `PS` | 页大小 | `1000` |
| `WN` | 车间/产线类型 | `CX` 成型；`ZK` 钻孔（压合 `YH` 本轮试空） |
| `DN` | 设备编码（单机） | `88.397.000006/1-ROU001` |

**示例**

```http
GET /api/cnc/Report/GetDeviceStatusBySp3?type=MONITOR&condition=PI:1;PS:1000;WN:CX
GET /api/cnc/Report/GetDeviceStatusBySp3?type=WHOLE&condition=PI:1;PS:1000;WN:CX
GET /api/cnc/Report/GetDeviceStatusBySp3?type=MONITOR&condition=PI:1;PS:50;WN:ZK
GET /api/cnc/Report/GetDeviceStatusBySp3?type=EAP_RECORD&condition=PI:1;PS:99999;DN:88.397.000006/1-ROU001
```

**`type=MONITOR` 行字段（实测）**

| 字段 | 样例/含义 |
|------|-----------|
| `CEQUIPMENT_CODE` | 设备编码 |
| `CEQUIPMENT_CODE2` | 短号（如 `01#`） |
| `CEQUIPMENT_NAME` | 设备名称 |
| `CREAL_STATUS` | `工作中` / `停机中` / `报警中` / `离线中` / `待机中` |
| `CMACHINE_TIME` | 最后上线/采集时间（近实时，样例与墙钟差约数分钟内） |
| `COEE` | 稼动率（0~1） |
| `CPROGRESS` | 当趟进度 |
| `CITEM_NO` | 生产型号 |
| `CFILE_NAME` | 当前程序/文件路径 |
| `SumAlarm` / `AlarmTime` | 报警次数/时长相关 |

成型 `WN=CX` 样例约 **46** 台有状态；钻孔 `WN=ZK` 列表可返回大量行。

**`type=WHOLE` 汇总字段**

| 字段 | 含义 |
|------|------|
| `CWHOLE_OEE` | 车间综合稼动 |
| `CWHOLE_START_RATE` | 开动率 |
| `CITEM_COUNTS` | 生产型号数 |
| `BASE_OEE_STR` / `BASE_START_STR` | 目标（如 `90.00%`） |

**`type=EAP_RECORD`（查看详情）**

| 字段 | 含义 |
|------|------|
| `CMACHINE_NAME` | 设备编码 |
| `CMACHINE_TIME` | 时间点（约 1 分钟一条） |
| `CREAL_STATUS` | 状态码（如 `STOP`，与 MONITOR 中文并存） |
| `CITEM_NO` / `CVERSION` | 型号/版本 |
| `CSCREEN_TEXT` | 屏幕/程序路径文本 |

→ 可支撑看板「近实时状态色」与详情时间线；**仍不是**振动/炉温等通用 SCADA 模拟量点位流。

### 9.2 联机稼动报表

| 方法 | 路径 | 页面 |
|------|------|------|
| `GET` | `/api/cnc/Common/GetWcInfo?type=CX` 或 `ZK` | 设备下拉（`CWC_ID/NO/NAME`） |
| `GET` | `/api/cnc/Report/GetOeeReport?type=DATE_OEE_NEW&condition=ST:...;ET:...;WN:CX;DT:DAY;DN:` | 成型稼动率 `/applndtData/MachineRate` |
| `GET` | `/api/cnc/Report/GetDrillOeeMachine?startDt=&endDt=&condition=&axle=0` | 钻机稼动率 |
| `GET` | `/api/cnc/Report/GetDrillOeeDay?startDt=&endDt=&condition=&axle=0` | 钻机按日 |
| `GET` | `/api/cnc/Report/GetCncOeeMachine?startDt=&endDt=&condition=` | 锣机稼动率 |
| `GET` | `/api/cnc/Report/GetCncOeeDay?startDt=&endDt=&condition=` | 锣机按日 |

稼动序列常见字段：`CX_NAME`、`CSHIFT_DATE`、`CY_VALUE1/2/3`（白班/晚班/日等，以页面为准）。

### 9.3 站点配置（设备联网）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/dt/SiteConfig/GetTreeList` | 站点树；页面有「新增/编辑」——**禁止点击**；本轮 UI 显示「暂无数据」，接口可有空树 |

### 9.4 第二轮未深挖（仍可能有接口）

夹头动态测试、水平线状态、AVI/AOI、3D/外部看板 iframe、配方写配置页等——需要时再只读补抓。成型报警分析页本轮加载不完整，优先仍用第一轮报警报表 + 维修单。

---

## 10. 抓包方法与覆盖说明

1. 浏览器登录 → 只打开设备相关菜单页 → 记录 Network 中 `/api/**`。  
2. 用 Bearer 复现 **GET** 与查询类 **POST Info/Page**。  
3. 第一轮：台账/维修/保养/点检；第二轮：成型/钻机状态监控与稼动、站点树。  
4. 本文不收录账号明文密码、JWT 全文、手机号邮箱等敏感信息。

---

## 11. 修订记录

| 日期 | 说明 |
|------|------|
| 2026-12-11 | 首版：登录、表单引擎台账/OEE/状态/故障码、报警报表、EAM 维修/保养、点检待检只读接口 |
| 2026-12-11 | 第二轮：补抓 CNC 联机实时状态 `GetDeviceStatusBySp3`、稼动报表、站点树；修正「实时接口是否存在」判断 |
