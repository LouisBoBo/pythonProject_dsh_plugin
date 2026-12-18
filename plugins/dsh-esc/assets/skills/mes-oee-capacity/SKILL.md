---
id: mes-oee-capacity
name: 设备稼动与 OEE
description: 鼎泰联机 MONITOR 快照诊断：唯一厂均、车间对比、各车间 OEE 末档与报警清单；不承诺近N天趋势或三率。
category: 生产运营
icon: https://api.dicebear.com/9.x/icons/svg?seed=OeeCapacity&backgroundColor=d1fae5
triggers:
  - OEE
  - 稼动率
  - 设备利用率
  - 停机分析
  - 综合效率
  - 联机快照
requiredConnectorIds:
  - mes
optionalConnectorIds:
  - mcp-chart
---

# 设备稼动与 OEE · 联机快照 SOP

读者是设备主管 / 生产主管 / 维修班组。目标是：**现在先查哪个车间、哪几台机**。  
数据源只有鼎泰联机 `GetDeviceStatusBySp3?type=MONITOR`（系统设置 → 设备MES）。

## 数据能力（写死）

| 有 | 无 |
|----|----|
| 唯一厂均 `plant_oee`（= `oee`，全员 COEE 算术平均） | 近 N 天趋势 / 日均 / 小时曲线 |
| 车间 `points`（CX / ZK） | 可用率 / 性能率 / 质量率 |
| `bottom_by_workshop`：各车间 OEE 最低至多 10 台（含 status） | 工单 / 产出 / 良率 / 库存 |
| `alarms`、`non_running` | 日期窗口生效 |

用户给「近 10 天」等窗口：标题可带窗口，正文必须写「实为当前快照，日期不生效」，**禁止**写 10 日均值或画时间序列。

## 取数

- **优先只调一次** `zr_esc_mes_query` `kind=oee`（已含厂均、车间、末档、报警）。
- 不必再调 `capacity`（与 `oee` 同快照）；禁调 `output` / `work_order` / `yield` 等。
- **禁止**再调设备分析问数 / 其它插件数字进本报告（避免出现第二、第三套「厂均」）。

## 口径（必须遵守）

1. 厂均**只写** `plant_oee`（或同值 `oee`）一行；不要并列「加权另算 / 问数均值」。
2. 车间表只用 `points[]`（`workshop_code` / `value` / `device_count` / `running_count`）。
3. 低 OEE 机台**只抄** `bottom_by_workshop.CX` / `.ZK`（或返回的车间键）；每台用返回的 `status`，禁止写「状态清单未含」。
4. 报警 P0 **只抄** `alarms[]`；状态与 OEE 禁止互替（报警也可高 OEE；工作中也可低 OEE）。

## 分析骨架（四节）

### 1. 厂级与车间快照

表：范围 | OEE | 联机/运行/非运行 | 证据字段。  
判读：明显低于厂均的车间优先；全厂同步低则先排产/主料。

### 2. 低 OEE 与报警

- 按车间列出 `bottom_by_workshop`（至多 10 台/车间）。
- 另表列出全部 `alarms`（P0）。
- 需要时点到 `non_running` 中 OEE=0 且非报警的机台。

### 3. 盲区

1. 无历史趋势。  
2. 无三率。  
3. 某车间不足 10 台则写「该车间仅返回 N 台末档」。  
4. 区段仅 CX/ZK（锣/钻）；SMT 等无数。  
5. **不要**再写「三套厂均不一致」——本连接器只有一套 `plant_oee`。

### 4. 建议

`优先级 | 动作 | 谁来验证`。P0 落到 `alarms` 与末档中的具体编码。

## 出图

车间 OEE、某车间末档：柱/条。禁止 line / 三率雷达。图题含「快照」。

## 落盘资料库（必须）

`zr_mom_save`：`filename`=`OEE与稼动快照_<当日或用户窗口>.md`，标题含「快照」。成功写资料库路径；失败写未落盘原因。用户说不用存则跳过。
