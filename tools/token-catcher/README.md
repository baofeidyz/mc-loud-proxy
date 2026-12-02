# TokenCatcher

两个形态，同一套钩子逻辑：**自动获取云盘令牌**并写入代理的 `config.json`。

| 形态 | 位置 | 适用 |
|---|---|---|
| **Chrome 扩展** | `chrome/` 目录 | 电脑上用（推荐，代理与本机同机时零配置推送） |
| **APK**（WebView 壳，12KB） | `MainActivity.java` + `build.sh` | 手机 Termux 场景 |

## Chrome 扩展版

MV3，content script 以 `world: "MAIN"` 注入 `yun.139.com`，直接 hook 页面自己的
`JSON.parse` / `fetch` / `XHR`（与 APK 版同一套钩子）；截获后经隔离世界 content script →
service worker `POST /setup`，地址与 adminToken 在扩展「选项」里配置。

加载（开发者模式，不上商店）：

1. `chrome://extensions` → 开「开发者模式」
2. 「加载已解压的扩展程序」→ 选 `chrome/` 目录
3. 扩展「选项」：推送地址默认 `http://127.0.0.1:8787`；代理跑在 Docker 里或别的机器时填 `adminToken`
4. 正常打开云盘网页版登录，扩展图标出现绿色 ✓ 即成功；黄色 `!` 表示推送失败，悬停选项页可看原因

注意：service worker 控制台（`chrome://extensions` → TokenCatcher → service worker）
有详细日志；令牌经明文 HTTP 推给本机回环，跨机使用同 APK 版的注意事项。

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
