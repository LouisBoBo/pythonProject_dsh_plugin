/**
 * 开发期 MES/ERP 风格台账。字段对齐现场常见编码，数值由确定性种子生成，禁止随意乱编。
 * 真 API 接入后本文件仅作 Mock 回退，不进入生产结论。
 */
import type { DeviceRecord } from '../types.js'

export const MOCK_PLANT = {
  plantCode: 'JXDT-PCB-01',
  plantName: '江西鼎泰 · PCB 一厂',
  shift: 'A',
  timezone: 'Asia/Shanghai',
} as const

/** 固定设备台账：id 稳定，可被工具与报告引用 */
export const MOCK_DEVICES: readonly DeviceRecord[] = [
  {
    id: 'dev-smt-01',
    name: '1# 贴片机',
    line: 'SMT-A',
    assetCode: 'ERP-FA-2021-0148',
    mesCode: 'MES-EQ-SMT-A-01',
    costCenter: 'CC-SMT-A',
    model: 'NPM-W2',
    vendor: 'Panasonic',
    online: true,
    updatedAt: '',
  },
  {
    id: 'dev-smt-02',
    name: '2# 贴片机',
    line: 'SMT-A',
    assetCode: 'ERP-FA-2021-0149',
    mesCode: 'MES-EQ-SMT-A-02',
    costCenter: 'CC-SMT-A',
    model: 'NPM-W2',
    vendor: 'Panasonic',
    online: true,
    updatedAt: '',
  },
  {
    id: 'dev-reflow-01',
    name: '1# 回流焊',
    line: 'SMT-A',
    assetCode: 'ERP-FA-2019-0082',
    mesCode: 'MES-EQ-RF-A-01',
    costCenter: 'CC-SMT-A',
    model: 'XPM3i',
    vendor: 'Heller',
    online: true,
    updatedAt: '',
  },
  {
    id: 'dev-aoi-01',
    name: '1# SPI/AOI',
    line: 'SMT-A',
    assetCode: 'ERP-FA-2022-0033',
    mesCode: 'MES-EQ-AOI-A-01',
    costCenter: 'CC-QC-A',
    model: 'S3088',
    vendor: 'Koh Young',
    online: true,
    updatedAt: '',
  },
  {
    id: 'dev-cnc-01',
    name: '成型 CNC-3',
    line: 'FAB-B',
    assetCode: 'ERP-FA-2018-0211',
    mesCode: 'MES-EQ-CNC-B-03',
    costCenter: 'CC-FAB-B',
    model: 'V33i',
    vendor: 'Makino',
    online: false,
    updatedAt: '',
  },
  {
    id: 'dev-plt-01',
    name: '电镀线 2#',
    line: 'PLT-C',
    assetCode: 'ERP-FA-2017-0065',
    mesCode: 'MES-EQ-PLT-C-02',
    costCenter: 'CC-PLT-C',
    model: 'DT-PL-200',
    vendor: '鼎泰自制',
    online: true,
    updatedAt: '',
  },
] as const

export type MetricSpec = {
  metric: string
  label: string
  unit: string
  base: number
  amp: number
  thresholdLow?: number
  thresholdHigh?: number
}

/** 按设备类型绑定测点；阈值来自工艺常识，Mock 内写死便于核对 */
export const METRICS_BY_DEVICE: Record<string, MetricSpec[]> = {
  'dev-smt-01': [
    { metric: 'vibration_rms', label: '主轴振动 RMS', unit: 'mm/s', base: 1.8, amp: 0.6, thresholdHigh: 3.2 },
    { metric: 'nozzle_vacuum', label: '吸嘴真空度', unit: 'kPa', base: -72, amp: 8, thresholdLow: -85, thresholdHigh: -55 },
    { metric: 'feeder_miss', label: '飞达抛料率', unit: '%', base: 0.35, amp: 0.25, thresholdHigh: 1.2 },
    { metric: 'temp_cabinet', label: '电柜温度', unit: '℃', base: 38, amp: 6, thresholdHigh: 55 },
  ],
  'dev-smt-02': [
    { metric: 'vibration_rms', label: '主轴振动 RMS', unit: 'mm/s', base: 2.4, amp: 1.1, thresholdHigh: 3.2 },
    { metric: 'nozzle_vacuum', label: '吸嘴真空度', unit: 'kPa', base: -68, amp: 10, thresholdLow: -85, thresholdHigh: -55 },
    { metric: 'feeder_miss', label: '飞达抛料率', unit: '%', base: 0.9, amp: 0.55, thresholdHigh: 1.2 },
    { metric: 'temp_cabinet', label: '电柜温度', unit: '℃', base: 42, amp: 7, thresholdHigh: 55 },
  ],
  'dev-reflow-01': [
    { metric: 'zone3_temp', label: '3 区炉温', unit: '℃', base: 185, amp: 8, thresholdLow: 170, thresholdHigh: 200 },
    { metric: 'zone5_temp', label: '5 区炉温', unit: '℃', base: 245, amp: 6, thresholdLow: 235, thresholdHigh: 255 },
    { metric: 'conveyor_speed', label: '链速', unit: 'cm/min', base: 90, amp: 4, thresholdLow: 80, thresholdHigh: 100 },
    { metric: 'o2_ppm', label: '氮气残氧', unit: 'ppm', base: 420, amp: 80, thresholdHigh: 800 },
  ],
  'dev-aoi-01': [
    { metric: 'false_call_rate', label: '误报率', unit: '%', base: 2.1, amp: 1.2, thresholdHigh: 5 },
    { metric: 'cycle_time', label: '节拍', unit: 's', base: 18, amp: 3, thresholdHigh: 28 },
    { metric: 'camera_temp', label: '相机温度', unit: '℃', base: 36, amp: 4, thresholdHigh: 48 },
  ],
  'dev-cnc-01': [
    { metric: 'spindle_load', label: '主轴负载', unit: '%', base: 0, amp: 0, thresholdHigh: 85 },
    { metric: 'coolant_flow', label: '冷却液流量', unit: 'L/min', base: 0, amp: 0, thresholdLow: 8 },
    { metric: 'vibration_rms', label: '振动 RMS', unit: 'mm/s', base: 0, amp: 0, thresholdHigh: 4 },
  ],
  'dev-plt-01': [
    { metric: 'bath_temp', label: '槽温', unit: '℃', base: 48, amp: 3, thresholdLow: 44, thresholdHigh: 52 },
    { metric: 'current_density', label: '电流密度', unit: 'A/dm²', base: 2.2, amp: 0.4, thresholdLow: 1.6, thresholdHigh: 3.0 },
    { metric: 'ph', label: '槽液 pH', unit: '', base: 4.2, amp: 0.25, thresholdLow: 3.8, thresholdHigh: 4.6 },
    { metric: 'rectifier_ripple', label: '整流纹波', unit: '%', base: 1.1, amp: 0.6, thresholdHigh: 3 },
  ],
}

export type AlarmTemplate = {
  code: string
  level: 'info' | 'warning' | 'critical'
  title: string
  detail: string
  source: 'mes' | 'scada' | 'erp'
}

export const ALARM_TEMPLATES: Record<string, AlarmTemplate[]> = {
  'dev-smt-01': [
    {
      code: 'SMT-VAC-02',
      level: 'warning',
      title: '吸嘴真空波动',
      detail: 'MES 采集：吸嘴 #12 真空度短时跌破工艺下限，已自动重试贴装。',
      source: 'mes',
    },
  ],
  'dev-smt-02': [
    {
      code: 'SMT-VIB-01',
      level: 'critical',
      title: '主轴振动超阈',
      detail: 'SCADA：振动 RMS 连续 3 个采样点 > 3.2 mm/s，关联飞达抛料上升。',
      source: 'scada',
    },
    {
      code: 'SMT-FEED-07',
      level: 'warning',
      title: '飞达抛料偏高',
      detail: 'MES：近 30 分钟抛料率 1.45%，超工艺阈值 1.2%。',
      source: 'mes',
    },
  ],
  'dev-reflow-01': [
    {
      code: 'RF-O2-03',
      level: 'warning',
      title: '残氧偏高',
      detail: 'SCADA：氮气残氧接近 800 ppm 预警线，检查氮气管路压力。',
      source: 'scada',
    },
    {
      code: 'RF-MAINT-01',
      level: 'warning',
      title: '回流炉月度保养待办',
      detail: 'ERP 待保养：热风马达与滤网点检模板 · 计划窗口内未关闭。',
      source: 'erp',
    },
  ],
  'dev-aoi-01': [
    {
      code: 'AOI-PM-01',
      level: 'warning',
      title: 'AOI 开班点检未完成',
      detail: '待检任务：光源亮度与对位校准 · 窗口内未完成。',
      source: 'mes',
    },
  ],
  'dev-cnc-01': [
    {
      code: 'CNC-OFF-01',
      level: 'critical',
      title: '设备离线',
      detail: 'MES 心跳丢失；ERP 保养工单 WO-2026-0312 状态为「待完工」。',
      source: 'erp',
    },
  ],
  'dev-plt-01': [
    {
      code: 'PLT-PH-02',
      level: 'info',
      title: '槽液 pH 漂移提醒',
      detail: 'MES 化验：pH 靠近下限，建议本班次补加。',
      source: 'mes',
    },
  ],
}
