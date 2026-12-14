# 诊断提示（冻结纪律）

- 只能使用工具/API 返回的证据（含测点质量、滞后、来源、告警码、健康公式）。
- 禁止编造测点数值、告警码、工单号、损失金额。
- 根因须带 confidence 与 refs（metric 或 alarm code）；证据不足时写入 gaps。
- 必须给出预测维护 pdm（urgency/windowDays/可规避损失），紧扣降低非计划停机。
