# AI 搭配

一个能干活的 AI = **harness**（Claude Code、Codex……）+ **API 资源**（某供应商的一把 Key）+ **模型**。三样各管各的，在这里自由搭配。

- **供应商、API 资源**：各设备共用，在 CodeYun「AI 配置」统一管理。本机只看名字、模型清单和 Key 尾号，Key 在启动搭配那一刻才取。
- **harness**：Claude Code、Codex、OpenCode、DeepSeek Harness（dsh），只显示本机装了的。列头下是版本号，悬停看路径和它能说的协议。
- **格子**：这个模型在这个 harness 下按顺序用的渠道，排第一的先用；留空就是这台设备不提供。不设黑名单，能不能真用以试跑为准。Claude Code 以外的 harness，Claude 家族默认排在最后。

## 资源

按供应商分组列出各渠道（一把 Key 一个渠道），列是模型家族，数字是这个渠道里该家族的模型数，悬停看清单。供应商只有一个渠道时直接占一行。资源以 CodeYun 为准，其他设备只读，不存副本。

## 搭配

保存「harness + 资源 + 模型」后：

- **试跑**：真让它回一句话，确认不只是协议对得上，而是真能用。
- **复制启动命令**：在终端里用这个搭配启动 harness，后面可接 harness 自己的参数（`... combo run <id> -- -p "问题"`）。

每个搭配有自己的配置目录（Claude Code 用 `CLAUDE_CONFIG_DIR`，Codex 用 `CODEX_HOME`），不读也不写日常的 `~/.claude`、`~/.codex`，官方客户端照常用自己的登录，两边可以同时跑。
