# mcloud-ai-proxy

把中国移动云盘内置的 AI（灵犀）包装成一个 **OpenAI 兼容接口**，让任意客户端（ChatBox、Kelivo、自研 App、Agent 框架）都能把它当成标准 `/v1/chat/completions` 使用。

上游只有文本对话通道，没有 tools 协议。本项目把工具调用做成**提示词 + 文本标记**的模拟层，并把执行权交回客户端 —— 也就是说：**模型负责说要调什么，客户端负责真正执行**。

## 特性

- **OpenAI 兼容**：`/v1/chat/completions`、`/v1/models`，支持流式（SSE）
- **客户端工具透传**：客户端传 `tools`，模型输出的调用以标准 `tool_calls` 返回，由客户端执行，结果用 `role:"tool"` 回传后模型继续
- **多调用**：一次响应可返回多个 `tool_calls`，各带稳定 `id`
- **参数校验**：按客户端声明的 JSON Schema 校验，缺必填字段要求模型重出，不替它猜
- **模型自动发现**：启动时拉上游模型清单，新模型上线无需改代码
- **身份覆盖**：上游会自称"中国移动云盘 AI 助手/灵犀"，可覆盖为实际模型名（可关）
- **进度行**：模型每轮末尾输出 `[进度] 已完成：…；现在：…`，代理校验后提到任务下方
- **令牌热更新**：`POST /admin/token` 推送新令牌，写回配置并立即生效，不用重启
- **上下文预算**：按模型窗口压缩历史，优先保住最新任务

## 在 Windows 上运行

代理本身是纯 Node，Windows 直接可用（工具透传、模型、`/setup`、`/admin/token` 全部正常）。

```powershell
# 1. 装 Node 18+：https://nodejs.org/
node --version

# 2. 下载本仓库，进目录
cd mcloud-ai-proxy

# 3. 启动（双击 start.cmd 也行）
start.cmd
# 或者命令行：
powershell -ExecutionPolicy Bypass -File start.ps1
# 停止： start.cmd stop    状态： start.cmd status

# 4. 打开设置页粘贴令牌
start http://127.0.0.1:8787/setup
```

**Windows 上更省事的取令牌方式**：不需要书签，浏览器 F12 直接看，或用 `token-refresh/refresh.mjs`（Playwright 自动抓取并推送）。

**Windows 上不可用的内置工具**：`open_app`、`list_apps`、读 mod jar 的 `javap` 相关能力——它们依赖 Android 的 `pm`/`am`/`dumpsys`。其余能力不受影响。

---

## 快速开始

```bash
# 1. 依赖：Node 18+（Node 26 实测），只需内置模块
node --version

# 2. 配置：可以完全不填
cp config.example.json config.json
# authorization 留空也行 —— 用下面的 APK 登录一次会自动写进去
# account / realToken 从令牌解析，userId 启动时自动换取并写回

# 3. 启动（Android 上必须用 bash，见下）
bash start.sh

# 4. 取令牌（三选一）
#    a) 手机装 TokenCatcher.apk，在里面登录一次，自动推送（最省事）
#    b) 手机浏览器打开 http://127.0.0.1:8787/setup 粘贴令牌
#    c) 电脑 F12 复制 Authorization，再粘贴到 /setup

# 5. 验证
curl -s http://127.0.0.1:8787/health
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"huoshan_deepseek_v4_1_flash","messages":[{"role":"user","content":"你好"}]}'
```

> **Android / Termux**：`/storage/emulated/0` 以 noexec 挂载，`./start.sh` 会 Permission denied，必须 `bash start.sh`。

> **怎么取 `authorization`**：手机浏览器打开 [`docs/get-token.html`](docs/get-token.html)，两个书签脚本，全程手机上完成，不需要电脑和 F12。拿到后只需填这一项。

## 配置

| 字段 | 说明 |
|---|---|
| `authorization` | **只需这一项**，填完整 `Basic xxx` |
| `account` | 可选，留空时从令牌里解析 |
| `realToken` | 可选，留空时从令牌里解析 |
| `userId` | 可选，留空时用令牌向 `user-njs` 换取并写回 |
| `baseUrl` | 上游地址，默认 `https://ai.yun.139.com` |
| `model` | 默认模型 |
| `port` / `host` | 监听地址，默认 `8787` / `127.0.0.1` |
| `apiKey` | 设置后 `/v1` 需要 `Authorization: Bearer <apiKey>` |
| `adminToken` | 设置后启用 `POST /admin/token` |
| `debug` | 打印请求体、对话与上游模型 |

环境变量优先级高于配置文件：`MCLOUD_ACCOUNT`、`MCLOUD_REAL_TOKEN`、`MCLOUD_AUTHORIZATION`、`MCLOUD_USER_ID`、`PORT`、`PROXY_KEY`、`ADMIN_TOKEN`、`MCLOUD_MODEL` 等。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查，含 `tokenExpiresAt` |
| GET | `/v1/models` | 模型清单（优先上游实时列表） |
| POST | `/v1/chat/completions` | 对话，支持 `tools`、`stream` |
| POST | `/admin/token` | 更新 Authorization（需 `x-admin-token`） |
| GET/POST | `/setup` | 本机设置页：粘贴任意文本自动提取令牌并保存（仅回环地址） |
| POST | `/raw` | 调试：原样打印上游 SSE 并落盘 |

### 工具调用协议

客户端正常传 `tools` 即可，代理会把清单写进提示词，并要求模型输出：

```
<tool_call>{"name":"工具名","arguments":{...}}</tool_call>
```

代理解析后转成标准 `tool_calls` 返回。也兼容 DeepSeek 原生 DSML 与裸 JSON。

## 环境变量（行为开关）

| 变量 | 默认 | 作用 |
|---|---|---|
| `TOOLS_MODE` | `client` | `client` 客户端工具为主；`cloud` 旧行为；`all` 全量 |
| `DELEGATE_TOOLS` | `1` | `0` 一律代理内部执行 |
| `IDENTITY_MODE` | `always` | `always` / `auto` / `off`，身份覆盖开关 |
| `PROGRESS_MODE` | `on` | 进度行开关 |
| `MAX_TOOL_ROUNDS` | `20` | 内部工具执行最大轮次 |
| `MCLOUD_DUMP_SYS` | 关 | `1` 时把完整系统指令与正文落盘，便于核对提示词 |
| `MODS_DIRS` | 见代码 | 额外扫描的 mods 目录（冒号分隔） |

## 已知限制

- 上游没有原生 tools 协议，工具调用靠文本标记，**弱模型可能只描述不调用**；代理会拒绝空参数并要求重出，但不保证 100%
- **图片理解未打通**：上传链路（createFile → PUT → complete）可用，但聊天侧 `imageList` 返回空内容，`fileList` 报"文件不存在"，需要抓 App 真实请求确认字段
- 令牌会过期（通常数周），过期需重新获取，可用 `/admin/token` 热更新
- 上游模型受账号白名单限制：目录里有的模型不一定能切
- 上下文窗口小（部分模型仅 9000 字符），工具清单会占用可观预算

## 安全

- `config.json` 含账号与令牌，**不要提交**
- `/admin/token` 能改上游凭据，务必设随机 `adminToken`，且不要把端口暴露到公网
- 本项目通过非公开接口访问上游，仅供个人学习与自用，请自行评估账号风险

## 目录

```
server.mjs          主程序（单文件）
start.sh            启动/停止/状态
config.example.json 配置模板
```

## 许可

见仓库 LICENSE。
