---
id: equipment-morning-brief
name: 设备晨会简报（领导演示）
description: 一次调用 zr_esc_equipment_brief 取完整晨会包（含 report_markdown）；禁止编造，provisional 停机只报名单。
category: 生产运营
icon: https://api.dicebear.com/9.x/icons/svg?seed=EquipMorningBrief&backgroundColor=bbf7d0
triggers:
  - 设备晨会
  - 领导简报
  - 给领导看
  - 设备演示
  - 当前设备情况
  - 此刻稼动
requiredConnectorIds:
  - mes
optionalConnectorIds:
  - mcp-chart
---

# 设备晨会简报 · 领导演示 SOP

读者是厂长 / 设备部长 / 生产主管。目标是 **3 分钟拍板**。  
**只调用一次** `zr_esc_equipment_brief`。

## 取数（硬规则）

1. 调用 `zr_esc_equipment_brief`（参数传空字符串即可）。
2. 若返回含 `report_markdown`：**原样给领导**，保留图，少改字，**禁止改数字**。
3. 停机小时若仍在汇总 → 只催办机台名单，不把累计小时当正式损失。
4. 任一块取数失败 → 该节写「暂缺」，禁止填假数。

## 对领导表达（硬）

- 多图少字；有图先图后表。
- 禁止出现：接口路径、MONITOR、UUID、`provisional`、JSON 字段名、`mes.*`。
- 用「稼动 / 正在报警 / 请您拍板」，不用内部术语。

## 禁止

- 近 N 天稼动/停机曲线硬编
- 置信度百分数冒充物理根因
- 展开「三天内保养 200+ 台」
- 拆成多次查询代替本工具

## 落盘

`zr_mom_save`：`设备晨会简报_<上海当日>.md`。用户说不用存则跳过。
