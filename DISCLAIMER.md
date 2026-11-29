# 免责声明与使用须知

## 本项目是什么

`mc-loud-proxy` 是一个**本地运行的协议转换工具**：把上游 AI 服务的 HTTP 接口包装成 OpenAI 兼容格式，
供**使用者本人的账号**在自己选择的客户端里调用。

- 单文件 Node 服务，零第三方依赖，只监听本机或使用者自己配置的地址；
- 不提供服务器端账号池、共享令牌、代登录等任何多账号服务；
- 获取令牌的方式是：使用者在**自己的浏览器 / WebView 里正常登录**，登录成功后把本人令牌交给本地代理。

## 本项目不包含什么

明确地说，它**没有**下列任何能力，也不接受这类功能的提交：

- 免登录、绕过验证码、绕过设备指纹或请求签名；
- 破解、破解会员、绕过付费或额度限制；
- 批量注册、撞库、盗取或猜测他人凭据；
- 未授权访问、控制他人账号或他人计算机信息系统；
- 收集、回传使用者数据到作者或任何第三方服务器。

令牌只保存在使用者本机的 `config.json` 中；访问日志只记录“请求是否带鉴权”（`auth=y/n`），
不会打印令牌内容。

## 使用者的责任

1. 仅可对**自己拥有合法使用权的账号**使用本项目。
2. 上游接口未公开提供，使用它**可能违反上游的服务条款**，由此产生的限速、封号、服务中断等后果，
   由使用者自行承担。
3. 不得将本项目用于批量注册、撞库、盗取凭据、绕过风控，或任何危害计算机信息系统安全的行为。
4. 不得将本项目用于商业转售、代充、代登录等经营性用途。

## 与厂商的关系

本项目为个人学习与自用工具，**与所述服务的提供方无任何关联**，未获其授权、认可或支持。
项目内不包含该厂商的前端代码、图标、商标或其他受版权保护的素材。

## 无担保

本项目按“现状”提供，不附带任何明示或默示的担保，包括但不限于适销性、特定用途适用性
与不侵权担保。作者不对使用本项目造成的任何直接或间接损失承担责任，也不提供技术支持。

## 分发与停止

- 作者保留随时停止分发、修改或删除本项目的权利。
- 若相关权利人或监管机构提出异议，作者将立即停止分发并删除相关代码与文档。

---

## English (short)

This project is a **local protocol adapter**: it converts an upstream AI HTTP API into an
OpenAI-compatible interface for use with **your own account** in a client of your choice.

It contains **no** authentication bypass, no cracking, no credential harvesting, no account
pooling, and it uploads no user data. Credentials stay in your local `config.json`; access logs
record only whether a request carried authorization (`auth=y/n`).

Use it only with accounts you are entitled to use. Undocumented upstream APIs may violate the
provider's terms of service; any rate limiting or account suspension is your own responsibility.
This project is not affiliated with, endorsed by, or supported by the upstream provider, is
provided "as is" without warranty, and the author may stop distributing it at any time.
