---
id: equipment-loss-review
name: 设备故障分析
description: 一次调用 zr_esc_equipment_loss：近30天故障分类（描述再拆）/复发/未闭环 + 本班必断 + 停机旁证；与晨会「此刻」互补。
category: 生产运营
icon: https://api.dicebear.com/9.x/icons/svg?seed=EquipFaultAnalysis&backgroundColor=fecaca
triggers:
  - 设备故障分析
  - 故障分析
  - 故障分类
  - 怎么减少故障
  - 故障复盘
  - 维修闭环
  - 未闭环维修
  - 近几天停机
  - 近10天停机
  - 非计划停机趋势
requiredConnectorIds:
  - mes
optionalConnectorIds:
  - mcp-chart
---

# 设备故障分析 · SOP

读者是厂长 / 设备部长。主问：**故障长什么样、集中在哪、怎么少发**，从而压非计划停机。  
不是此刻晨会快照；也不是单机知识库根因全文。  
**只调用一次** `zr_esc_equipment_loss`。

## 取数

1. 调用 `zr_esc_equipment_loss`（参数空字符串即可）。
2. 有 `report_markdown` → **原样给领导**，保留图，不改数字。
3. 停机章节是**后果旁证**；缺日 **禁止补成停机 0**。

## 对领导

- 叙事顺序：结论 → 故障分类 → 集中与复发 → 未闭环 → 停机旁证 → 怎么减少故障。
- 多图少字；占比用饼、排行用柱（工具已处理好）。
- 禁止：接口名、MONITOR、UUID、JSON、`mes.*`、编造故障机理。
- 单机细因 / 换件方案：提示侧栏「故障根因研判」，本场景不批量调诊断。
- 不要做成「近 N 天 OEE 曲线」。

## 与晨会 / 根因研判区别

| | 晨会简报 | 本场景 | 侧栏根因研判 |
|---|---|---|---|
| 时间 | 此刻 | 近 30 天故障 + 近 10 天停机旁证 | 单机当次 |
| 重点 | 稼动/报警/今日停机/必断 | 分类、复发、未闭环、减故障 | 知识库+相似工单 |

## 落盘

`zr_mom_save`：`设备故障分析_<上海当日>.md`。用户说不用存则跳过。
