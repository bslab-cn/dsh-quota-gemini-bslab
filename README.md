# BSLab · DSH Quota & Free Gemini Hub (`dsh-quota-gemini-bslab` v0.13.5)

> **简体中文** | [English](./README.en.md) | 官网：[bslab.cn](https://bslab.cn)
>
> **v0.13.5 更新亮点**：修复异步配额首次返回挂载徽章后输入框模型切换 `MutationObserver` 未重新绑定的问题并消除陈旧 `props` 闭包；`Info.plist` 版本探测接入 `mtime` 内存缓存、剪贴板辅助调用全面异步化（消除主线程子进程阻塞），全局流式刷新升级为冷却合并节流。

> [!NOTE]
> **配套依赖说明**：
> - **额度监控、思考档位切换、`/md` 长文阅读与 `/dsh-host` 远程维护**：**开箱即用，无需额外软件**。
> - **免费 Gemini「网页池」外包通道（`/web`）**：优先复用本机官方 **Gemini.app**；如需使用网页端自动接力，请先配套安装并启动 **[BrowserOS neo](https://browseros.com)** 并登录 `gemini.google.com`。
>
> **面向 Antigravity、Claude Code、Codex 与 Free Gemini 的 DeepSeek Harness (DSH) & DSH Go 双端额度与算力中枢** — 内外双环 5 小时/周池余量监控与精确重置倒计时、手动思考强度直选与覆盖、免费谷歌 Gemini 桌面端/网页端 60 万字符零消耗直通引擎（4 层抗改版防线）、电脑端远程维护（`/dsh-host`）与长文阅读。
>
> **Unified Quota Meter, Reasoning-Effort Selector & Free 600K Gemini Hub for DeepSeek Harness & DSH Go** — dual-ring 5h/weekly quota for Antigravity, Claude Code, Codex & Gemini, manual reasoning-effort controls, free Gemini Desktop/Web dual-channel engine, and remote host ops.

---

## 核心亮点一览

| 模块 | 解决的痛点 | 核心能力 |
| :--- | :--- | :--- |
| **内外双环 AI 余量徽章 + 动态多池融合（v0.10.0）** | 5 小时余量看着满，周池早就见底一用就撞墙；多账号/多工具余量分散难看 | 桌面端底栏原生 18×18 双层同心环（**外环 5 小时 / 内环周总额度**）+ 电量三色阶 + 点开看 **Antigravity / Gemini / Claude Code / Codex / OpenAI** 全家族双条与**精确重置倒计时**（独立 Claude 真余量自动去重取代）；原生接入 **DSH Go 手机端协议 v1** 绘制同款双环 |
| **★ 思考强度直选 & `/effort` 手动覆盖** | 上游模型列表不显示思考强度档位、切换不便 | 自动展开 `★ 思考强度直选` 置顶分组并补全 `reasoning` 元数据；支持 `/effort auto\|low\|medium\|high\|xhigh\|max` 手动切换 |
| **「网页池」600K 零消耗双通道直通（4 层抗改版防线）** | 深度调研/长文档审稿太费主池周额度、网页版又爱闷机子或拒答 | **官方桌面端 Gemini.app 优先（支持 60 万字符同会话分批投喂 + 4 层抗改版兜底）+ 专属浏览器 BrowserOS neo 自动备用**；内置 PDF/Office 零依赖正文提取、L0 项目骨架脱敏打包、**6 秒思考心跳与真增量流式**、罐头拒答识别重试、续聊原网页与防爆窗命令行托管 |
| **电脑端 DSH 远程维护（`/dsh-host`）** | 人在外面用手机端想升级或重启电脑端，怕一重启把跑了一半的任务杀掉 | 远程检查更新、零打断软刷新界面、**不打断排队等空闲自动重启（`restart wait`）**、取消排队、以及**强制重启并断点自动续跑（`restart force`）**，与 DSH Go 手机端维护页原生联动 |
| **双端实用斜杠工具集** | 手机端/桌面端查余量、看长文档、压缩上下文反复折腾 | 集成 `/quota`、`/go-status`、`/md`（原生排版+翻页+目录）、`/effort`、`/web`、`/dsh-host` 以及原生 `/compact` 缺失时的自动桥接 |

---

## 功能详解 / Features

### 1. 输入框底栏「内外双环 AI 余量小徽章」+ 详情弹窗（桌面端 & 手机端联动）
- **一眼看穿双层真实额度**：桌面端输入框右侧原生绘制 18×18 高清同心双环——**外环 = 5 小时短窗余量，内环 = 周总额度余量**，旁附等宽百分比数字，彻底杜绝“5 小时显示 100% 实则周额度已耗尽”的误判；
- **iPhone 电量三色阶提醒**：`> 50%` 翡翠绿 → `21%–50%` 暖琥珀黄 → `≤ 20%` 珊瑚红；任一池 `≤ 20%` 时外框自动轻红警示；
- **全家族详情弹窗与重置倒计时**：点击小环即弹出全家族明细，一屏展示 Google (Gemini) / Anthropic (Claude) / OpenAI 各家族的 5 小时池与周池双进度条及**精确重置倒计时**，自动感应并置顶高亮当前会话所用模型池；
- **零额外轮询驱动手机端双环**：后端直接读取本机 `~/.dsh/agy-accounts/pool.json`，将双池余量与倒计时透传至模型分组元数据，配合 **DSH Go 手机端** 无缝绘制同款双环与倒计时。

### 2. ★ 思考强度直选 & `/effort` 手动覆盖
- **思考强度直选分组（`00-effort-direct`）**：自动展开本机通道下支持思考强度的模型档位（低 / 中 / 高 / 超高），置顶常用主力模型（默认 `gemini-4-neon`、`gemini-4-carbon`、`gemini-helium`），并自动补全上游目录缺失的 `reasoning` 元数据；
- **手动临时覆盖（`/effort`）**：随时发送 `/effort low|medium|high|xhigh|max` 临时锁定思考强度，发送 `/effort auto` 恢复跟随所选模型默认档位。

### 3. 底栏「网页池」胶囊：官方桌面端 600K 优先 + 网页版防拒答流式直通引擎
- **双通道自动接力（0 消耗反重力额度）**：
  - 默认 `transport=auto`：**优先调用官方桌面端 `Gemini.app`**（支持高达 **600,000 字符**超长材料同会话分批投喂），桌面端未运行或不可用时自动无缝回退至 **BrowserOS neo** 网页版；也可用 `/web transport=desktop|web|auto` 强制指定；
- **零依赖办公文档提取 & L0 项目骨架脱敏打包**：
  - 勾选「附带本项目」或传指定目录/文件时，自动零依赖解析 `.docx` / `.xlsx` / `.pptx` / `.pdf` 正文内容；
  - 自动去重同类定稿/审阅双份文档、自动降权参考法规、脱敏常见敏感密钥，并在材料头部生成 **L0 项目文件全貌骨架**；
- **彻底根治网页版闷机子与罐头拒答**：
  - **真增量流式 + 6 秒思考心跳**：思考期每 6 秒推送实时心跳防界面假死，正文字段 1.5 秒级增量回传并支持尾部锚点容错续吐；
  - **防罐头拒答护栏与跨进程排队锁**：自动识别多种罐头拒答话术并触发冷却自动重试；跨进程同账号串行排队加错峰缓冲，防止多窗口并发撞风控；
- **跨池协作闭环与超时补抓**：
  - 内置 `plan`（方案规划）/ `review`（硬核复核）/ `research`（联网调研）/ 自由角色预设，支持一键开关联网、是否保留网页记录、以及**原网页断点续聊**（自动防重复灌大包）；
  - 成品自动落盘至 `双子星外包成果/` 并更新 `LATEST.json` 索引与质量门禁判定，自动生成跨池**交接便签**；
  - 若后台长思考超时未抓回，直接发 **`/web fetch <pageId>`** 即可把写完的成品补抓归档；随时发 **`/web doctor`** 一键体检桌面端、浏览器端口与排队锁状态。
- **附带独立防爆窗命令行托管工具（`web-gemini-cli.mjs`）**：
  - 已随包发布，适合脚本或后台任务直接托管调用（支持 `--role`、`--attach-project`、`--git-diff` 复核差异包、`--test-log`、`--continue-url auto`、`--transport`、`--doctor`、`--latest`、`--dry-run`、`--json`）；运行进度走 `stderr`，完成时 `stdout` 仅输出落盘路径、判定与约 300 字摘要，绝不倾倒全文撑爆终端或上下文窗口。

### 4. 电脑端 DSH 远程维护（`/dsh-host`）
配合 DSH Go 手机端维护页或任意对话窗口发送斜杠命令即可远程管护电脑端 DSH：
- `/dsh-host status`：查看电脑端运行状态、活跃任务数与官方新版本更新；
- `/dsh-host probe` 只读查询当前进程、运行中会话和排队状态。刷新窗口或重载插件不会被误认成重启电脑端 DSH。
- `/dsh-host restart wait --all-sessions` 等所有会话空闲后重启，包括发起操作的会话。首次远程操作前，请在能直接操作电脑时确认能重新连接。
- `/dsh-host reload`：零打断软刷新电脑端前端界面；
- `/dsh-host restart wait`：**不打断排队重启**——若电脑端有在途任务则拦截硬杀，静待全部任务自然收尾并稳定空闲后再自动重启；
- `/dsh-host cancel`：取消已排队的自动重启；
- `/dsh-host restart force`：记录在途任务断点后立刻强制重启，重启完成自动续跑。

### 5. 全部实用斜杠命令速查

| 命令 | 说明与常用示例 |
| :--- | :--- |
| `/quota` | 一屏表格展示各模型家族 5 小时额度、周总额度与精确重置倒计时 |
| `/go-status` | 一屏总览插件状态、5 分钟热缓存窗口、双池通道状态与全家族额度 |
| `/effort <模式>` | `status` / `auto` / `low` / `medium` / `high` / `xhigh` / `max` |
| `/web` 或 `/web-gemini` | 支持 `/web plan`、`/web review`、`/web research`、`/web ch`、`/web continue`、`/web latest`、`/web fetch <pageId>`、`/web doctor`、`/web transport=auto\|desktop\|web`、`/web off` |
| `/dsh-host <动作>` | `status` / `reload` / `restart wait` / `restart force` / `cancel` |
| `/md [序号]` | 列出授权目录与当前工作区最近修改的 `.md` 文档，支持 `/md 1` 原生排版阅读、`/md 1 p2` 翻页、`/md toc 1` 查看目录 |
| `/compact` | 当官方原生 `/compact` 未启用时自动桥接至 `/acompact` 或 `/acp` |

---

## 安装与配置 / Installation & Configuration

### 通过 npm 安装（推荐）

```bash
dsh plugin add dsh-quota-gemini-bslab
```

### 通过 GitHub 安装

```bash
dsh plugin add github:bslab-cn/dsh-quota-gemini-bslab
```

### 可选配置（`cordis.patch.yml`）

在 DSH 配置目录 `cordis.patch.yml` 的 `id: dsh-go-effort` 区块下可按需定制：

```yaml
- insert:
    - id: dsh-go-effort
      name: "dsh-quota-gemini-bslab"
      config:
        enabled: true
        providerId: "00-effort-direct"
        providerName: "★ 思考强度直选"
        sourceProviders:
          - antigravity
        pinModels:
          - gemini-4-neon
          - gemini-4-carbon
          - gemini-helium
        patchOriginalCatalog: true
        labelStyle: "zh"
        autoCompactWindow: 400000
        showQuotaInGroupName: true
        mdRoots: []   # 可填自定义 Markdown 文档检索根目录数组
```

---

## 本地测试 / Testing

```bash
npm test
```

---

## 安全说明 / Security

- **全路由强制连接准入校验**：全部后端 HTTP 接口（`/api/dsh-go-effort/quota`、`/api/dsh-go-effort/outsource`、`/api/dsh-go-effort/host-ops`、`/api/dsh-go-effort/host-reload-stream`、`/api/dsh-go-effort/freefall-screen`）均强制接入 DSH 宿主连接准入层（`connection.requestRejection(req)` / `connection.admit(req)`）；若宿主缺少 `connection` 服务则直接跳过挂载，未认证或跨站请求返回 `401` / `403`；
- **脱敏打包与重启保护**：外包项目材料打包前自动执行敏感密钥与凭证脱敏；远程维护接口默认拦截存在在途任务时的硬重启，防止误杀正在运行的会话。

---

## 更新日志

### v0.13.5
- 修复异步配额首次返回挂载徽章后输入框模型切换 `MutationObserver` 未重新绑定的问题，并通过 `propsRef` 消除陈旧闭包。
- 为 `Info.plist` 版本读取引入 `mtime` 内存缓存并将剪贴板辅助调用全面异步化，消除主线程子进程阻塞；流式刷新升级为冷却合并节流。

### v0.13.4
- 底栏双环余量徽章接入 DSH 原生 `modelDirectories` 响应式目录与 `[data-provider-id][data-model-id]` 精准兜底，排除自家「网页池」按钮误判，切换模型后即时联动更新。
- 服务端修复 `agent.model.current()` 与会话 `model/selection` / `request/header` 事件解析，并补齐 `codex` 通道组名额度标注与 DSH Go 手机端同步联动。
- 保留并区分「反重力 · Claude」与「独立 Claude 订阅」两个独立额度池，不再混显或误删。
- 切到 DeepSeek 等无固定周池的按量模型时，底栏切为中性灰色空双环「按量」态并保留全池弹窗入口，不再冒充显示反重力进度。

### v0.13.3
- 桌面端隐藏 `lan-direct` 与 `phone-bridge` 机器命令回调卡片，减少无效视觉噪音。
- 翻新中英文说明书，完善插件市场双语简介、检索热词与图标双写元数据。

### v0.13.2
- 修复 Cordis 隔离代理访问 `ctx.root` 导致启动崩溃的问题并补齐回归测试。
- 修复额度插件混装交接并保全续跑断点，保留续跑投递未知状态防止重放。
- 支持 DSH Go 服务替换后重新挂载，按会话与授权目录固定 Markdown 编号映射。

### v0.13.1
- 补齐 npm 安装包所需的 `lan-transfer.js` 局域网传输模块与静默查额度支持。

## DSH 效率全家桶联动

本插件可独立使用，与同系列桌面插件及手机端配合时自动形成全栈工作台闭环：

| 组件 | 核心定位 | 与本插件的协同方式 |
| :--- | :--- | :--- |
| **[dsh-quota-gemini-bslab](https://github.com/bslab-cn/dsh-quota-gemini-bslab)**（本插件） | 双环 AI 额度/用量、手动思考强度直选、免费双子星 600K 直通与远程控制 | 负责模型层算力调度、双池余量透传、`/compact` 统一桥接与 `/dsh-host` 远程运维后端 |
| **[dsh-compact-preview-bslab](https://github.com/bslab-cn/dsh-compact-preview-bslab)** | 上下文压缩、预览、侧栏置顶与办公文档直开全家桶 | 底栏按钮并排零冲突；共享 `/md` 长文阅读入口；将 `/compact` 桥接交由本插件统一维护 |
| **[dsh-image-video-canvas-bslab](https://github.com/bslab-cn/dsh-image-video-canvas-bslab)** | 五通道多引擎 AI 生图与视频无限画布 | 共用本机 `BrowserOS neo` 通道习惯，形成“文稿/代码推理省额度 + 视觉/视频无限画布创作”全能工作台 |
| **DSH Go 手机端** | 移动端远程连接与随身协作 | 直接消费本插件透传的双池余量与倒计时绘制同款双环，并直连 `/api/dsh-go-effort/host-ops` 与 `/outsource` 实现手机端双池切换与远程排队重启 |

## License

MIT
