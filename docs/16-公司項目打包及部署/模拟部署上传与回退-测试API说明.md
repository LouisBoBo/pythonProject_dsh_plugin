# 模拟部署上传与回退 · 测试 API 说明

**性质**：临时联调桩。正式接口到位后关掉开关并替换适配器。  
**原则**：**不写死端口、不写死插件名**。每个公司项目一个本机后端目录（一个 Port），多插件按画像/nginx 对应。  
**版本**：`dsh-cursor-chat` `0.3.103+`

---

## 1. 开关

```json
{
  "mockProjectRelease": true,
  "mockProjectReleaseHost": "6684"
}
```

| 值 | 含义 |
|----|------|
| `6684` | 名称历史遗留；**实际 = 工作区解析的本机测试宿主**（任意端口） |
| `local` | 假目录，不碰真实宿主 |

---

## 2. 工作区必须能解析出什么

| 项 | 怎么来 | 用途 |
|----|--------|------|
| 后端目录 | 工作区根 / `06.CoreServer` / 插件目录下的 **`.ci-server-home`**（绝对路径，一行） | Plugins、重启脚本 |
| 端口 | 该目录 `Config/service.info.json` → `Port` | 只停/启该端口；选 `restart-{Port}.ps1` |
| Web 落点 | 优先 nginx：`location /subapp/{子应用名}` 的 `alias`（且 conf 反代到该 Port）；否则 `.ci-web-home` + 唯一目录匹配 | 覆盖 dist |
| 插件名 | 项目管理「本次可部署」行：Server=程序集名，Web=`vue` 的 subapp | 与产物、落点对齐 |

解析失败 → **部署失败并给人话原因**，绝不猜错目录。

骏亚示例（仅示例，代码不写死）：

```text
.ci-server-home → C:\Users\Yu\Desktop\6684
service.info.json Port → 6684
Web JYDZ → nginx alias → …\CIWeb\subapp\CI.Web.Plugins.JYDZ
```

其他项目只要各自 `.ci-server-home` 指向自己的后端目录（例如 Desktop\6690），即可自动用 6690。

---

## 3. 安全约束

- 仅「开发」环境；正式拒绝  
- App 暂不接文件宿主  
- Server 停服只杀 **service.info 里的 Port**，不碰其它端口  
- 快照里记下当时 `liveDir/port`，回退优先用快照，避免中途改映射回错盘  

---

## 4. 验收

1. 确认工作区有正确的 `.ci-server-home`  
2. 完全退出再开 → 开发环境点「部署」  
3. Server DLL 落到该 Port 的 `Plugins\`；Web 落到 nginx 解析出的子应用目录  
4. 「回退」恢复部署前文件  

正式 API：关 `mockProjectRelease`，换真适配器即可。
