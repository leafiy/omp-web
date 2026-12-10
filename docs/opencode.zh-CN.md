# 在网页里使用 OpenCode

先用运行网页服务的系统账号在终端完成 `opencode auth login`。打开项目，在新对话的引擎选择器中选择 **OpenCode**。网页查找服务 PATH 和用户安装目录（含 `~/.opencode/bin`）；如需固定安装，设置 `OMP_WEB_OPENCODE_EXECUTABLE` 为可执行文件的绝对路径。

模型列表来自当前项目下的 `opencode models`。不手动选模型时，使用 OpenCode 自己的默认配置。网页不读取、复制或更改提供商凭据。只打开可信项目：原生 CLI 会按自身规则加载项目资源。

- 聊天通过 `opencode acp` 的标准输入输出通信，不监听 HTTP 端口。文本和图片随 `session/prompt` 发送；只有原生握手声明支持图片时才接受图片。停止使用 `session/cancel`，收到提示的最终响应才结束该轮。
- 当 OpenCode 要求授权时，网页只提供拒绝或原生的一次性许可，不授予永久权限。遇到不支持的客户端方法、无法显示的一次性许可、超时或取消，一律不批准。网页不会改变 OpenCode 原本已配置的工具权限。
- 侧栏只列网页创建的 OpenCode 会话。网页 ID 为 `opencode:<原生 ID>`；历史展示副本在 `~/.local/state/omp-web/opencode/sessions`，不是模型上下文。重新打开会话时，使用原生 ID 和记录的项目路径执行 `session/load`，不会续接其他会话。网页改名只改展示副本。
- 不提供 OpenCode 的终端历史导入、Fork、删除、手动压缩、技能目录、上下文用量估算或 CLI 更新。需要这些操作时使用原生 CLI；不要通过切换网页引擎来迁移上下文。

兼容性记录：本机 OpenCode 2.5.1 曾通过 ACP v1 `initialize` 握手。握手不代表模型对话、工具调用或发布已验证。离线协议测试在 `lib/opencode.test.mjs`，使用临时假进程，不调用真实模型。
