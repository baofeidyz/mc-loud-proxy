# 工具调用是怎么实现的

上游（中国移动云盘 AI）**没有 `tools` 协议**：请求体里没有工具字段，响应里也没有 `tool_calls`。
所以本项目用「提示词 + 文本标记 + 代理解析」模拟工具调用，并把执行权按工具类型分派给
**代理自己**或**客户端**。

本文按一次真实调用的顺序，把每一步的实现讲清楚。

---

## 1. 端到端时序

```
客户端 (DSH/Kelivo/…)
  │  POST /v1/chat/completions  { messages, tools:[…], stream }   ← 声明可用工具
  ▼
代理 buildClientDialogue()
  │  ① 把工具清单（名称 + 参数 + JSON Schema）写进对话开头的 [客户端工具声明]
  │  ② 把「当前用户任务」「历史」「进度账本」拼进同一段 dialogue
  ▼
上游 /api/outer/assistant/chat/v2/add
  │  模型按提示词要求输出  <tool_call>{"name":"read","arguments":{…}}</tool_call>
  ▼
代理 extractToolCalls() 解析
  │  ③ 参数按客户端 schema 校验（缺必填 → 要求模型重出）
  │  ④ 判定执行归属：
  │      · 手机/网络类内置工具 → 代理本地执行
  │      · 客户端声明了同名工具 → 转成标准 OpenAI tool_calls 返回给客户端
  ▼
客户端执行 → 回传 {"role":"tool","tool_call_id":"…","content":"…"}
  ▼
代理 resolveToolTurn() 结果回灌，继续问上游（最多 MAX_TOOL_ROUNDS 轮）
  ▼
最终回答（标记已清洗）→ 返回客户端
```

---

## 2. 提示词注入：清单的三档压缩

工具清单直接决定上下文预算，所以按剩余空间分三档（`buildClientDialogue`）：

| 档位 | 形态 | 何时使用 |
|---|---|---|
| 完整 | `名称(参数) + description(≤500字) + 完整 JSON Schema` | 默认 |
| 紧凑 | `[名称, 描述前50字, 去掉 description/title 的 schema]`，一行一个 JSON | 清单超过预算 |
| 索引 | `名称(参数,带*为必填)` 一行行列出，再按与当前任务的匹配度展开少量高频工具 | 仍然超预算 |

之所以这么设计：DSH 一次会传 55 个工具，光描述约 14K 字符；而部分上游模型只有 9000 字符窗口。
不压缩的话，工具清单会把对话本身挤掉。

工具清单**只写进提示词**，不进请求体的任何结构化字段——上游没有这个字段。

---

## 3. 模型输出格式与兼容

要求模型只输出：

```
<tool_call>{"name":"工具名","arguments":{…}}</tool_call>
```

可以一次输出多个。解析器同时兼容三种真实见到的形态：

| 形态 | 来源 | 处理 |
|---|---|---|
| `<tool_call>` 标记 | 本项目提示词 | 主路径 |
| DeepSeek 原生 DSML（`＜｜｜DSML｜｜＞invoke` 一类） | 模型固有习惯 | 兼容解析 |
| 裸 JSON 对象（`{"name":…,"arguments":…}`） | 弱模型 | 兜底识别 |

解析入口：`extractToolCalls(text)`；判断正文是否还残留标记：`hasToolMarkup()`；
清理残留：`cutToolNoise()`（把 `<tool_call>`、DSML 片段从正文剥掉，绝不发给用户）。

---

## 4. 参数校验：不替模型猜

`validateClientArgs(value, schema)` 支持 `type / required / additionalProperties / enum / const /
anyOf / oneOf / minItems / maxItems / minLength / maxLength`。

校验失败时**不执行、也不猜参数**，而是把错误回灌给模型要求重出：

```
工具 read 参数校验失败：arguments.file_path 缺少必填字段。
本批尚未执行，请按原始客户端 schema 重新输出完整参数，不要输出 DSML。
```

这一轮不计入"已执行"，所以不会出现"命令没跑却宣称跑完"。

---

## 5. 执行归属：谁来真正干活

`shouldRunInternally(name, callerToolNames)` 的判定顺序：

1. 不在内置清单里 → 交客户端；
2. 属于 `PROXY_ONLY_TOOLS`（`open_app` / `list_apps` / `web_search`）→ **代理执行**（客户端没有这些能力）；
3. 客户端声明了同名工具（或 `CALLER_ALIASES` 里的别名）→ **交客户端**，避免抢活；
4. 其余 → 代理执行。

别名映射（客户端工具名 ↔ 内置工具名）：

| 内置 | 客户端别名 |
|---|---|
| `read_file` | `read` |
| `write_file` | `write` |
| `run_cmd` / `bash` | `bash` |

> `list_dir` 曾经映射到 `glob`/`ls`，实测两者语义都不对（`glob` 必填 pattern 且只返回文件），已取消映射，改由代理本地执行。

内置工具共 9 个：`open_app`、`list_apps`、`web_search`、`bash`、`run_cmd`、
`read_file`、`write_file`、`list_dir`、`inspect_jar`（读 mod jar 的 javap 系列）。

行为开关：

| 变量 | 默认 | 含义 |
|---|---|---|
| `TOOLS_MODE` | `client` | `client` 以客户端工具为主；`cloud` 旧行为；`all` 全量注入 |
| `DELEGATE_TOOLS` | `1` | `0` 时一律代理内部执行（不交给客户端） |
| `MAX_TOOL_ROUNDS` | `20` | 一次请求内最多追问几轮 |

---

## 6. 多轮循环与预算

`resolveToolTurn()` 把工具结果拼回对话再问一轮，直到模型不再输出调用或达到上限。

每一轮都从**同一个客户端请求**的重试预算里扣（`MAX_UPSTREAM_TRIES`，默认 6），
所以"20 轮工具 × 每轮 3 次重试"这种放大不会发生；耗尽直接返回 `retry_exhausted`。
重试之间还有退避（300ms 起、指数增长、带抖动）。

---

## 7. 结果回灌与进度账本

工具结果按 OpenAI 格式回传：

```json
{"role":"tool","tool_call_id":"call_xxx","name":"read","content":"文件内容"}
```

代理不会原样堆进提示词，而是做两件事：

1. **压缩旧结果**：只保留最近 2 条工具结果全文，更早的压成「首 400 字 + 原长」；
2. **派生进度**：从账本算出「[本任务已返回结果的调用] read a.js ×2；最近：read b.js」，
   贴在当前任务下方。这段**只进提示词，不进用户可见正文**——模型不用自己写进度，
   也就不会出现"进度行漏到回答里"的问题。

---

## 8. 失败与重试（和工具相关的部分）

| 现象 | 处理 |
|---|---|
| 上游回「为您推荐以下功能」卡片（有附件时报的误判） | 识别后改写触发词 + `enableForceLlm` 重试 |
| 空回答（`finishReason=stop` 但正文与思考为空） | 识别后 `enableForceLlm` 重试，最多 `EMPTY_RETRIES` 次 |
| 输入超长 | 预算折半重建提示词重试（`BUDGET_RETRIES`） |
| 上游不可达（VPN 掐 TLS） | 502 `upstream_unreachable`，不再误报 500 |

---

## 9. 已知限制

- 弱模型可能"只描述不调用"（说"我来读一下"然后停下），提示词里已明确要求立即输出标记，但不保证 100%；
- 工具清单占预算，模型窗口小时会被压成索引形态，生僻工具的参数细节可能被裁掉；
- 工具是文本协议，无法像原生 function calling 那样强约束，参数合法性靠校验兜底。

---

## 10. 调参速查

```bash
TOOLS_MODE=client          # client | cloud | all
DELEGATE_TOOLS=1           # 0 = 全部代理执行
MAX_TOOL_ROUNDS=20         # 单请求工具轮上限
MAX_UPSTREAM_TRIES=6       # 单请求上游调用总预算（含工具轮与重试）
```

对应的实现位置：`buildClientDialogue()`（清单注入与压缩）、`extractToolCalls()`（解析）、
`validateClientArgs()`（校验）、`shouldRunInternally()`（归属）、`resolveToolTurn()`（多轮）。
