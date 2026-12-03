# TokenCatcher

两个形态，同一套钩子逻辑：**自动获取云盘令牌**并写入代理的 `config.json`。

| 形态 | 位置 | 适用 |
|---|---|---|
| **Chrome 扩展** | `chrome/` 目录 | 电脑上用（推荐，代理与本机同机时零配置推送） |
| **APK**（WebView 壳，12KB） | `MainActivity.java` + `build.sh` | 手机 Termux 场景 |

## Chrome 扩展版

MV3，content script 以 `world: "MAIN"` 注入 `yun.139.com`，直接 hook 页面自己的
`JSON.parse` / `fetch` / `XHR`（与 APK 版同一套钩子）；截获后经隔离世界 content script →
service worker `POST /setup`，地址与 adminToken 在扩展面板的「配置」里设置。

加载（开发者模式，不上商店）：

1. `chrome://extensions` → 开「开发者模式」
2. 「加载已解压的扩展程序」→ 选 `chrome/` 目录
3. 点扩展图标打开面板：推送地址默认 `http://127.0.0.1:8787`；代理跑在 Docker 里（哪怕端口只映射到本机）或别的机器上时填 `adminToken`
4. 打开云盘网页版登录一次，扩展图标出现绿色 ✓ 即成功

> 扩展安装、更新，或在 `chrome://extensions` 里点过「重新加载」之后，**已经打开的云盘标签页要刷新一次**，
> 钩子才会重新生效。面板的「云盘页面」一栏会提示这种情况。

### 排查

点扩展图标打开面板（右键 →「选项」会在标签页里打开同一个面板）：

| 区域 | 内容 |
|---|---|
| 状态总览 | 令牌要经过五步：云盘页面（钩子有没有注入）→ 页面流量（`JSON.parse` / `fetch` / `XHR` 调用次数）→ 截获令牌 → 推送代理 → 代理状态。哪一步亮红/亮黄，下面就跟着原因和建议 |
| 测试连接 | `GET /health` 确认代理可达，再用一条**空内容** `POST /setup` 验证 adminToken 是否被接受（不会改动令牌） |
| 重推上次令牌 | 同一个令牌在一个页面里只自动推一次。修好地址或 adminToken 后点它即可，不用重新登录（内容存在浏览器会话里，关闭浏览器后清空） |
| 复制诊断信息 | 把配置、钩子统计、代理状态和日志复制成文本，提 issue 时直接粘贴（已脱敏） |
| 配置 | 推送地址与 adminToken。地址会自动补协议、去掉末尾的 `/setup`，并实时提示常见写法问题；改成非本机地址后点「保存」会申请该主机的访问权限 |
| 日志 | 最近 200 条事件（注入、截获、推送、配置变更、扩展重载），只存脱敏账号，不存令牌 |

面板会把失败原因翻译成人话，常见的几种：

| 现象 | 原因与处理 |
|---|---|
| 「云盘页面：钩子没有响应」 | 页面比扩展先打开，里面是旧脚本。刷新云盘标签页 |
| 「连不上代理」 | 代理没启动、端口不对，或换了地址没授权。按提示里的 `curl …/health` 命令验证 |
| 「HTTP 403：需要 adminToken」 | 请求不是从代理本机回环到达的（Docker 端口映射、远程主机）。填上代理的 `ADMIN_TOKEN` 后「重推上次令牌」 |
| 「HTTP 400：没找到合法的 Basic 令牌」 | 截到了登录令牌但没识别到手机号（面板会标出「没识别到手机号」）。在登录页输入手机号后再点登录，或到代理的 `/setup` 页手动粘贴 |
| 「地址不对（HTTP 404 / 401）」 | 地址带了 `/setup`、`/v1` 之类的路径，或端口上跑的不是本代理 |
| 「扩展没有访问 … 的权限」 | 地址不是 `127.0.0.1` / `localhost`。回到「配置」重新点「保存」并允许权限提示 |

角标：成功显示绿色 ✓ 亮 8 秒；失败显示黄色 `!`，一直保留到下一次成功（或点「清空日志与状态」），悬停可见结果。

注意：令牌经明文 HTTP 推给代理，只往 `127.0.0.1` 发是安全的；跨机使用同 APK 版的注意事项。
service worker 控制台（`chrome://extensions` → TokenCatcher → service worker）仍有日志输出。

## APK 版

云盘的 AI 接口要 `Authorization: Basic base64("pc:手机号:令牌")`。这个令牌只在**登录响应**里出现一次，
网页版没有 AI 助手，抓不到；手动 F12 复制又要每两三周重复一次。

TokenCatcher 直接加载网页版登录页，注入钩子截获登录响应里的 `token`，连同手机号一起
POST 给本机的代理 `/setup`，代理自动拼成 `Basic` 串并写回配置。

## APK 用法

1. 装 APK（`TokenCatcher.apk`，debug 签名）
2. 打开，等页面加载
3. 手机号 + 验证码登录
4. 看到「令牌已写入代理 ✓」即成功

推送地址默认 `http://127.0.0.1:8787/setup`（代理跑在同一台手机上），**可以在顶部输入框改**：
代理跑在别的机器（如 Docker 宿主机）时，把地址改成 `http://<主机IP>:8787` 并填上代理配置里的
`adminToken`（服务端对非回环来源的 `POST /setup` 强制校验 `x-admin-token`，不填会被 403 拒掉）。

## 它做了什么

| 环节 | 实现 |
|---|---|
| 进网页版 | 伪装桌面 Chrome UA（手机 UA 会被强制跳「下载 App」） |
| 截令牌 | hook `JSON.parse`，扫登录响应里的 `token` / `authToken` |
| 截请求头 | hook `fetch` / `XMLHttpRequest.setRequestHeader`，取 `Authorization` |
| 取手机号 | 读登录页 `input` 里的 `1[3-9]\d{9}`，存 localStorage 复用 |
| 精简界面 | 检测到 `.login-box` 后加 `.mc-clean`，用 `visibility` 隐藏其余元素 |
| 推送 | `POST /setup`，只推像令牌的值；地址与 adminToken 在 App 顶部可改、即时保存；失败有节流提示，成功才提示 ✓ |

## 自己构建

Termux 里：

```bash
pkg install aapt apksigner dx zipalign openjdk-17
cd tools/token-catcher
bash build.sh
```

`build.sh` 会自动下载 `android.jar` 并生成 debug 签名，输出 `TokenCatcher.apk`。

## 注意

- debug 签名，安装需允许「未知来源」
- 令牌等同于账号凭据，推送走**明文 HTTP**：只往 `127.0.0.1` 发是安全的；改成其他地址意味着令牌
  会经过局域网/公网明文传输，仅在可信网络里这么做，并确保代理侧已设 `adminToken`
- 网页版登录会顶掉旧令牌（同账号会话互踢），所以**取令牌就用这个 App 登录**
