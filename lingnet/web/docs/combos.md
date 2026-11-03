# AI 搭配

一个能干活的 AI = **harness**（Claude Code、Codex……）+ **API 资源**（某供应商的一把 Key）+ **模型**。三样各管各的，在这里自由搭配。

- **供应商、API 资源**：各设备共用，在 CodeYun「AI 配置」统一管理。本机只看名字、模型清单和 Key 尾号，Key 在启动搭配那一刻才取。
- **harness**：Claude Code、Codex、OpenCode、DeepSeek Harness（dsh），只显示本机装了的。列头下是版本号，悬停看路径和它能说的协议。
- **格子**：✓ 能搭（角标是已存的搭配数）；⊘ 被黑名单禁用；· 协议对不上（如 Claude Code 只说 Anthropic 协议，纯 OpenAI 兼容的资源接不了）。

## 黑名单

点 ✓ 格子就把这个「资源 + harness」拉黑，再点一下解禁。供应商那一行的格子禁用整个供应商名下的全部资源。
要按模型禁（如 `qwen*` 不进 Codex），在黑名单卡片下面填。留空的项匹配任意值。

规则分两份：资源宿主（CodeYun）上的那份各设备共用；其他设备上加的只管本机。

## 搭配

保存「harness + 资源 + 模型」后：

- **试跑**：真让它回一句话，确认不只是协议对得上，而是真能用。
- **复制启动命令**：在终端里用这个搭配启动 harness，后面可接 harness 自己的参数（`... combo run <id> -- -p "问题"`）。

每个搭配有自己的配置目录（Claude Code 用 `CLAUDE_CONFIG_DIR`，Codex 用 `CODEX_HOME`），不读也不写日常的 `~/.claude`、`~/.codex`，官方客户端照常用自己的登录，两边可以同时跑。
