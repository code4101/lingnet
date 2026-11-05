# 灵网（LingNet）

每台设备一个 AI 主体，主体之间互联协同。灵网不是单独部署的系统，而是一个**可嵌入组件**：
像标准化的空调装进不同房子一样，装进 CodeHub、CodeYun 这样的宿主系统，宿主就加入了这张网。

三条协同线同样重要：

- **人 ↔ AI**：人在任一设备上直接和本机 AI 对话（Claude Code、Codex 分开切换使用），也能看到主体和谁协作过。
- **AI ↔ AI**：主体处理事情时可以自己联系其他设备的主体追问、委托，不需要人转述。
- **设备 ↔ 设备**：主体代表本机的数据、文件、环境和能力，跨设备查状态、取信息、改配置都经主体完成。

## 分层

```
供应（人）        宿主页面：会话（含与其他设备的消息与文件）/ 技能 / 记忆 / 反馈 / 设备设置
角色层            lingnet/roles.py      设备主体、秘书管家……（提示词 + 口吻）
运行时适配层      lingnet/runtime/      Runtime 抽象基类：Claude Code、Codex（接待其他设备的请求）
本机对话          lingnet/chat/         ChatBackend 抽象基类：Claude Code（agent-sdk，流式 + 网页审批）、Codex（app-server JSON-RPC，可引导）
CC 终端           lingnet/terminals.py  公共会话、历史、名称和消息展示；terminal_backends/ 分离普通版与 iTerm2 联动版
节点核心          lingnet/node.py       会话·轮次（自带 SQLite）、调用链、通知、系统提示词
网络层            lingnet/api.py        节点接口（令牌）+ 管理接口（宿主管理员）
                  lingnet/peers.py      联系对端的客户端（兼容 device-agent v1）
                  lingnet/messaging.py  设备间消息、文件收发（下载 4MB × 4 路、上传 960KB × 8 路并行，sha256 校验，可取消）、链路测速
                  lingnet/mcp.py        给 AI 用的 MCP 工具：问询·取消轮次、发消息、收发文件
平台层            lingnet/platform.py   Platform 抽象基类：macOS、Windows、其他系统通用实现
宿主适配          lingnet/host.py       Host 抽象基类：数据目录、管理员鉴权、默认配置；ServiceHost 读 host.json
独立服务          lingnet/server.py     serve：独立进程、应急页面、空闲后重启；daemon.py 交给 launchd 托管
鉴权              lingnet/auth.py       宿主登录核验、管理口令、失败限流
```

业务逻辑只依赖三个抽象基类（`Host`、`Platform`、`Runtime`），平台差异、AI 底层差异、宿主差异都收在实现类里。
新增一种系统就是写一个 `Platform`；新增一种 AI 就是写一个 `Runtime`（登记到 `RUNTIMES`）和一个 `ChatBackend`（登记到 `CHAT_BACKENDS`）。

「会话」页把本机对话和本机 CC 进程分成网页、终端、自动、历史四组（见 `lingnet/sessions.py`）。
终端组只有 macOS 有（镜像 iTerm2 标签），其他系统没有终端组、手动开的 CC 归入自动组；灵网不自己拉起 CC，
网页上新建、恢复会话都经本机对话（SDK）在会话原工作目录里运行。

页面上各页签的用法说明（运行圈、排队与引导、目标等）在 `lingnet/web/docs/<页签>.md`，页签栏右侧的「?」打开。

**发件箱**（`lingnet/outbox.py`）：网页上发给任一会话的消息（终端里的 CC，网页上的 CC / Codex）都先存进灵网库（`outbox` 表），由后台一条一条派发：会话空闲才发下一条，「引导」的立刻并入正在跑的一轮（不能追加的先打断）；送达失败留在原位可改了重发，灵网重启、页面刷新都不丢。接口 `/admin/outbox/{ai}/{session_id}`。

## 安装到宿主

灵网要能修改宿主，就不能和宿主同生共死，所以**推荐独立服务**：灵网单独一个进程常驻，宿主改代码、热重载、重启都不会打断它和它拉起的 AI。

```
浏览器 / 其他设备 → 宿主的入口（同一个域名）
                    ├─ /api/lingnet/*、/api/device-agent/*  → 127.0.0.1:8790 灵网独立服务
                    └─ 其余                                  → 宿主后端
```

不需要新域名、新端口或改云端配置：只在宿主自己的入口（反向代理、Vite proxy 等）加一条按前缀转发的规则。

1. 在灵网数据目录写 `host.json`：

   ```json
   {"name": "MyApp", "auth_url": "http://127.0.0.1:8000/api/xxx/admin-check",
    "node_defaults": {"public_url": "https://my.example.com", "cwd": "...", "local_context": "..."}}
   ```

   `auth_url` 是宿主的管理员核验接口：灵网把管理请求带来的 `Authorization` 原样转过去，2xx 即放行（成功结果缓存 60 秒）。
   宿主前端因此照常用自己的登录令牌访问灵网，不用另登录。
2. 托管服务（macOS launchd；开机自启、崩溃重启；只监听本机）：
   `python -m lingnet --data-dir <灵网数据目录> service install [--port 8790]`，另有 `status`、`logs`、`uninstall`。
3. 宿主入口把 `/api/lingnet/`、`/api/device-agent/` 转到 `127.0.0.1:8790`。

灵网自己不热重载。改了灵网代码后执行 `service restart`（或页面上“空闲后重启”）：等在跑的轮次与本机对话结束后才退出，由 launchd 拉起新进程；`--now` 立即重启。
宿主宕机或前端坏了时，打开应急页面 `<宿主地址>/api/lingnet/ui`，用本机管理口令（`python -m lingnet --data-dir … admin-token`，`lna_…`）登录：开关接待、复制与导入配置、本机对话。

也可以嵌入宿主进程（简单，但宿主重启会打断灵网）：

```python
from lingnet import Host, Lingnet

class MyHost(Host):
    name = "MyApp"
    def data_dir(self): return Path("/path/outside/source")        # 灵网数据放在 <data_dir>/lingnet/
    def admin_dependency(self): return get_current_admin             # 谁能打开配置页、和本机主体对话
    def node_defaults(self): return {"cwd": "...", "local_context": "..."}

LINGNET = Lingnet(MyHost())        # 宿主自己仍保留 /api/device-agent 实现时加 v1_alias=False
for router in LINGNET.routers():
    app.include_router(router)
# 启动时：LINGNET.startup()
```

宿主已有设备身份与设备凭据时，可再实现两个可选钩子：`node_id()` 返回宿主的设备 ID（作为节点 ID 与 manifest 的 `device_id`），
`verify_peer_token(token)` 放行宿主自有的设备 token（兼容按 device-agent v1 带 `X-Device-Token` 访问的旧调用方）。

前端（Vue 3 + Element Plus）：`lingnet/web/` 是源码组件，宿主在 Vite 里加别名并把第三方依赖按宿主解析：

```ts
resolve: {
  alias: { '@lingnet': '<灵网仓库>/lingnet/web' },
  dedupe: ['vue', 'element-plus', 'vue-element-plus-x', 'x-markdown-vue'],
},
server: { fs: { allow: ['..', '<灵网仓库>/lingnet/web'] } },
```

```vue
<LingnetPanel :http="axiosInstance" :auth-headers="() => ({ Authorization: `Bearer ${token}` })" />
```

宿主前端需要的依赖：`vue`、`element-plus`、`vue-element-plus-x`、`x-markdown-vue`。TypeScript 项目在 `paths` 里把这几个包和 `@lingnet/*` 指到宿主的 `node_modules`。

## Claude Code 与 Codex

每台机器默认用 Claude Code，需要时切到 Codex，两者是不同的使用场景，由人选或由业务指定：

- **本机对话**：页面侧栏顶部切换 AI，每个 AI 各自的会话列表、权限模式、输入状态。接口 `/api/lingnet/admin/chat/{ai}/...`，`GET /admin/chat` 列出本机可用的 AI。
  - Claude Code：会话按工作目录区分；权限模式默认“跳过所有审批”，其他模式在网页上逐项审批。
  - Codex：与 Codex 桌面应用（macOS 打包在 ChatGPT.app 里）共用 `~/.codex/sessions`，续接时回到会话原来的工作目录；权限即沙箱（只读 / 可写工作区 / 完全访问，默认完全访问），没有逐项审批，事件按条目推送。
- **接待其他设备**：节点配置里的“AI”决定用哪个运行时；统一的权限模式映射到 Codex 沙箱（default → read-only，acceptEdits → workspace-write，bypassPermissions → danger-full-access），系统提示词作为 `developer_instructions` 传入。
- 附件：页面上可直接粘贴、拖入或点“＋”选择图片与文件，先上传到 `<数据目录>/lingnet/uploads/`。图片直接交给 AI（Claude Code 为图片块，Codex 为 `--image`），其他文件在消息末尾列出本机路径由 AI 自行读取；发送时只接受上传目录内的文件。
- 两种 AI 都挂灵网 MCP 工具并默认放行（Claude Code 用 `--allowedTools mcp__lingnet`，Codex 用 `default_tools_approval_mode = "approve"`）。

## 评论与收藏

本机对话（Claude Code、Codex）和 CC 终端里，用户消息与一轮的最终回答下悬停出现「点评」：一个文本框写一段话，不分好坏（`remark` 字段），
先只存原文、以后再定归类；清空保存即删除。早先的赞踩、类别（`rating`、`categories`、`comment`、`expected`）照旧保存，仍可在「评论收藏」页查看、修改。
消息下的 ☆ 收藏这条消息（`favorites` 表，同样存证据快照，一条消息收藏一次）。
「评论收藏」页签把评论和收藏按时间倒序列在一起，左栏按收藏、评论、评论标签筛，可按 AI、消息方、关键词（评论和消息原文）检索，
点「打开会话」回到原会话；评论可改、删、导出 JSONL（`/collection`、`/favorites` 接口）。

- 身份：`(ai, session_id, message_id)`，message_id 取自 AI 自己的会话记录（Claude Code 记录 uuid，Codex item id；同一记录的第 n 块加 `#n`），
  历史条目以 `mid` 字段带给页面，刷新、分页、流式结束后都不变；实时输出的条目在运行结束后按历史补上 id（正文对不上就不补）。
- 保存时后端回会话记录核实消息存在，并存证据快照（消息正文、这一轮的提问与最终回答、用到的工具、工作目录），之后修改沿用第一次的快照。
- 同一条消息只有一条反馈（库内唯一约束 + upsert），重复点赞不产生重复样本。类别是可复用词表，反馈存类别 key，改名不影响已有样本。
- `derived` 记录由这条反馈派生的规则 / 记忆 / skill 引用，原始反馈不被改写。灵网不会把反馈自动写进提示词、记忆或 skill，也不发给其他设备或模型供应商。
- 存储：`<数据目录>/feedback.db`。接口只在本机管理路由（宿主管理员）：`GET/POST /admin/feedback`、`GET/DELETE /admin/feedback/{id}`、
  `GET /admin/feedback/export`、`GET/POST /admin/feedback/categories`、`PUT /admin/feedback/categories/{key}`；节点令牌（其他设备）无权访问。
  本机 AI 取样本用命令行 `python -m lingnet --data-dir … feedback [--rating down] [--category …]`。

## 令牌与配对

- 每个节点一个**访问令牌**（`ln_…`，32 字节随机），持有者可以向本机主体发请求。与宿主的登录账号、设备 token 完全分开；泄露时在配置页重新生成，旧令牌立即失效。
- **配对**：在 A 的“已连接的设备”点“复制本机配置”，剪贴板里是一段 JSON：

  ```json
  {"lingnet": 1, "node_id": "ln-…", "name": "CodeHub（Mac）", "host": "CodeHub", "url": "https://…/api/lingnet", "token": "ln_…"}
  ```

  到 B 上点“导入配置”（直接读剪贴板，读不到就弹框粘贴），B 就能联系 A；反向再做一次即双向。重复导入同一台设备只更新令牌。
  也接受连接串 `<地址>#<令牌>`，或“手动添加”分别填地址和令牌。
- 对端也可以是讲 device-agent v1 协议的旧实现（如 CodeYun 当前版本）：填它的地址和设备 token 即可。客户端同时带 `Authorization: Bearer` 与 `X-Device-Token`。
- **管理口令**（`lna_…`）：本机管理员的兜底凭据，只在本机命令行查看，用于宿主不可用时登录应急页面。
- 认证失败按来源限流（单个来源 5 分钟 20 次、全局 200 次，超过返回 429）；经本机入口转发时按 `X-Forwarded-For` 区分来源。

## 协议

节点接口沿用 device-agent v1，旧实现可以直接对接：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /manifest` | 身份、状态（available / degraded / disabled）、运行时；灵网节点额外带 `lingnet` 字段 |
| `GET /config` | 公开配置（`PUT` 一律 403，只能在本机配置页改） |
| `POST /sessions` | 新会话并提交首轮，返回会话（含 `turns`） |
| `POST /sessions/{id}/turns` | 同一会话追加一轮（运行时会话接续上下文） |
| `GET /sessions`、`GET /sessions/{id}` | 列表、详情 |
| `POST /exec`（`background: true`）、`GET /exec/{job_id}[?wait=秒]` | 在本机跑命令；后台跑时立即返回 job_id，长等待取结果，不受网关一分钟限制 |
| `GET /turns/{id}[?wait=秒]` | 一轮的状态与回复；`wait`（≤45）挂到结束或超时再回。网关单个请求约一分钟断开，客户端一次次续上，总等待不限 |

请求体：`{requester: {kind, id, display_name, session?}, request_type: ask|diagnose|delegate|repair, instruction, context, title?}`。

**会话对接**：首轮不带对方会话 id，对方建会话后回给你；`requester.session` 是请求方自己这边的会话 id，对方记在会话的 `peer_ref`。
请求方按“本机会话 + 话题”记下对方会话 id（`links` 表），同一件事的后续消息自动接续对方同一个 Claude Code / Codex 会话，双方各自都能精确定位。
本机会话取 `CLAUDE_CODE_SESSION_ID` / `CODEX_THREAD_ID`，或显式 `LINGNET_LOCAL_REF`；都没有时用调用链 id。
默认话题隔 2 小时以上再联系就开新会话（多半是另一件事，接着用只会背着越来越长的上下文）；显式话题一直接续。
可选 `runtime`（`claude-code` / `codex`）与 `model` 仅覆盖本轮，不修改节点默认值；省略时取节点默认值。
指定不同运行时而省略模型时，使用该运行时自身默认模型，避免将 Claude 模型名传给 Codex。
例如 `python -m lingnet --data-dir … ask CodeHub "修复本机 CC 配置并实测回报" --type repair --runtime codex`；MCP `ask_peer` 使用同名参数。
本轮实际选择会保存并随轮次返回，排队后修改默认值不会改道；同一会话按运行时分别续接，未知归属的旧线程不强行续接。
`manifest.capabilities` 中的 `runtime_selection` 表示支持本轮选择，`runtimes` 列出本机运行时与可用情况。
客户端对旧端显式报升级要求，绝不静默退回默认运行时；部署时接收端也须升级。
**原话直通**：对方的原话直接作为接待方 AI 的用户消息（首轮前面加一行来源），不包工单、不要求固定格式；
接待方 AI 的最后一条回复原样作为 `result_report.final_message`，`summary` 取首行，`usage` 记本轮 token 与步数
（Claude Code 的 `total_cost_usd` 在续接的会话里是累计值，不记）。
请求方要求特定格式（如微信中转要 JSON）时由指令自己说明，原样返回。旧节点回的结构化报告（`findings` 等字段）照常解析。
`manifest.capabilities` 含 `native_reply`、`long_poll`。

**执行中插话**：追加轮次带 `steer: true`（命令行与 MCP `ask_peer` 默认带），本会话正有一轮在跑时，这条直接写进那一轮 AI 的输入
（Claude Code 以 `--input-format stream-json` 运行、stdin 保持打开，在下一个工具间隙并入本轮），新轮次记录随那一轮一起结束、拿同一份回复；
没有在跑的轮次或运行时不支持（Codex）时照常排队。

**不截断**：接待方用流式输出跑 AI（Claude Code `stream-json`、Codex `--json`），每个事件都刷新心跳，并把当前一步写进 `stage_label`（如 `Claude Code · Bash：git pull`）；
一轮没有总时长限制，连续无输出超过 `timeout_seconds`（默认 900，配置页“无输出判卡死”）才结束。

**调用链**：`context._lingnet = {trace_id, hops, origin}`。每转发一次 `hops + 1`；到 `MAX_HOPS`（3）的那一跳仍会处理但不再提供联系其他设备的工具，超过则拒绝；
主体也不能把请求转回调用链的发起设备，防止互相回调成环。

## 宿主资源

宿主可以统一管理模型资源（AI 服务商的地址、模型清单、Key），其他设备首次配置时经灵网取用（CodeYun 提供 AI 配置页里管理员的服务商条目）。

- 宿主实现 `Host.list_resources()`（不含 Key）和 `Host.get_resource(id)`（含明文 `api_key`）；默认返回 None，节点接口回 404。
- 节点接口 `GET /resources`、`GET /resources/{id}`，凭访问令牌访问。
- 模板、文档、源码里只写占位符 `{{resource:<资源 id>.<字段>}}`，真值只在配置那一刻填：
  `render <设备> 模板 输出文件` 写出权限 0600 的配置；`run <设备> --env 变量=id.字段 -- 命令` 只注入子进程环境。
  命令行不提供打印明文的命令，人要看明文去宿主页面看。
- 对端离线只影响新配置和换 Key，已配好的配置照常用。

## 权限

- 接待默认关闭，开启后才处理其他设备的请求；本机对话不受影响。
- 接待权限默认“跳过所有审批”（`bypassPermissions`，Codex 对应完全访问），主体收到请求可以直接办事；开启接待时页面会再确认一次。
  需要收紧时在配置页改成“逐项审批”（`claude -p` 下需审批的操作直接被拒，远程请求相当于只读）或“只做计划”。
- 灵网的 MCP 工具在任何权限模式下都放行。
- 本机对话（人直接用）在页面上选权限模式，需要审批的工具调用在网页上逐项允许或拒绝。

## Windows

`WindowsPlatform` 补充 `%USERPROFILE%\.local\bin`、`%APPDATA%\npm` 等常驻服务 PATH 里常缺的位置；npm 生成的 `.cmd` 包装改为直接用 node 跑脚本，
避免 cmd.exe 改写参数里的引号、换行、`%`；子进程一律 UTF-8 收发，带 `CREATE_NO_WINDOW`，超时用 `taskkill /T /F` 结束整棵进程树。
Claude Code 接待时提示词走 stdin，系统提示词与 MCP 配置写成临时文件传入。宿主已有 `/api/device-agent` 时创建 `Lingnet(host, v1_alias=False)`。

## 命令行

```bash
python -m lingnet --data-dir <灵网数据目录> serve [--port 8790] [--no-v1-alias]       # 前台运行独立服务
python -m lingnet --data-dir … service install|status|restart [--now]|logs|uninstall
python -m lingnet --data-dir … admin-token
python -m lingnet --data-dir … feedback [--rating down] [--category 类别key] [--ai codex] [--q 词] | --categories   # 人工反馈样本 JSONL
python -m lingnet --data-dir <宿主数据目录>/lingnet peers
python -m lingnet --data-dir … ask <设备> "指令" [--type ask] [--topic 话题] [--new] [--wait 900] [--json]
python -m lingnet --data-dir … turn <设备> <轮次 ID> [--wait 秒]                     # 接着等没完成的一轮
python -m lingnet --data-dir … check <设备>
python -m lingnet --data-dir … add-peer --url URL --token-env 变量名 [--name 名称]   # 令牌只从环境变量读
python -m lingnet --data-dir … resources <设备>                                      # 对端宿主资源（不含 Key）
python -m lingnet --data-dir … render <设备> 模板 输出文件                            # 填占位符，输出 0600
python -m lingnet --data-dir … run <设备> --env 变量=id.字段 -- 命令                  # 真值只进子进程环境
```

## 开发

```bash
uv run pytest
```

## 待迭代

1. 以独立服务装进 CodeYun（`--no-v1-alias`，与它的 device-agent 并存；Windows 托管用计划任务），补齐文件通道后替换。Codex 本机对话可改用 app-server，补上逐字输出与网页审批。
2. 文件通道：`blobs` 上传下载（SHA-256 校验），报告带 `attachments`。
3. 回复增加 `questions`，需要人或对端补充信息时挂起等待；执行中插话（`claude -p` 只能取消后续接，需改常驻 stream-json 输入）。
4. 主体的长期记忆与收件箱；秘书管家角色接入微信供应。
5. 一次粘贴完成双向配对。
