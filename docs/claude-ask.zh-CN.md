# 问答模式

顶部引擎选择器里的“问答 (Claude)”新建一个通用问答对话。它使用本机 Claude Code 的登录和订阅额度，但不带入任何编程配置。

## 使用

- 第一次从选择器进入；之后在侧栏 `ask` 分组点 + 新建，旧的问答也在这个分组里。
- 默认模型是 `opus`，默认 Effort 是 `xhigh`（所选模型支持时）。两者都可以在输入框下方修改，所选模型会记住。
- 可以联网搜索、读网页、读你上传的文件和图片。不能运行命令，不能修改文件，不能读其他本机文件；这类请求直接拒绝，不弹确认框。
- 想改回答风格，把完整提示词写进 `~/.config/omp-web/ask-prompt.md`，它会替换内置提示词，不用重新构建。下次打开对话或新建对话时生效；删掉文件恢复内置版本。顶部“系统”面板显示当前使用的提示词。

## 实现

- 判定依据只有工作目录：`cwd` 等于 `~/.local/state/omp-web/ask`（可用 `OMP_WEB_ASK_DIR` 改）的 Claude 会话就是问答模式。会话的 `cwd` 不会变，所以恢复、`/restart`、Fork、Rewind 都保持问答模式。其他引擎不能在这个目录启动。目录由 `GET /api/engines` 创建，并以 `askDir` 返回给网页。
- 启动参数集中在 `lib/claude-ask.ts`：自定义 `systemPrompt`、`settingSources: []`、空的 skills / plugins / MCP、关闭 hooks 和 claude.ai 连接器，内置工具只有 `WebSearch`、`WebFetch`、`Read`。CLAUDE.md 和自动记忆不受 `settingSources` 控制，由子进程环境变量关闭。
- `Read` 不在自动允许列表里。附件保存在问答目录内，原生规则允许读取；目录外的读取会进入 `canUseTool`，一律拒绝。网页权限模式在这里不可用，避免 `auto` 放宽这条限制。
- 标题生成同样不读用户和项目设置。
