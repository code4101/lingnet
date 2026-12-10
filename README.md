# LingNet

独立的 LingNet 使用 Node.js + TypeScript 服务和 React 前端。领域协议、SQLite 存储与运行器适配层分别维护。真实模型可通过外部 CLI 接入。旧版 Python 服务作为只读对照、迁移数据源和切换期间的回退入口。

## 本机运行

需要 Node.js 24。

```powershell
npm ci
npm run server
# 另开一个终端
npm run dev
```

开发预览打开 `http://127.0.0.1:5182/#sessions/codex/workbench`。也可先运行 `npm run build`，再运行 `npm run server`，直接打开 `http://127.0.0.1:8793/#sessions/codex/workbench`。默认使用隔离演示运行器，数据位于 `~/.lingnet/preview.sqlite`。`LINGNET_DATA_DIR` 可指定独立数据目录。Vite 与 API 各自监听本机，端口为 5182 和 8793。

## 安装为独立服务

`npm pack` 会先做一次不带宿主私有组件的独立构建，再产出可安装的压缩包：

```powershell
npm pack
npm install -g .\lingnet-0.1.0.tgz
lingnet
```

安装后默认监听 `127.0.0.1:8793`，打开 `http://127.0.0.1:8793/#sessions/codex/workbench`。压缩包包含构建后的前端、服务和领域源码，不包含 CodeYun 的可选编辑器与文档工具；宿主需要这些能力时按原方式构建自己的前端。数据目录、运行器、供应和额度继续用下文的 `LINGNET_*` 环境变量配置。

## 运行模式

| 模式 | 配置 | 行为 |
| --- | --- | --- |
| 隔离演示 | 默认 | 使用示例会话和确定性回复，能体验完整的本地入队、重连、流式输出和回复落盘 |
| 旧版只读对照 | `LINGNET_LEGACY_URL` 和短期 `LINGNET_LEGACY_TOKEN` | 通过旧版公开 GET 接口读取会话树、可分页的历史消息和内嵌图片、历史附件、分页归档、价格、备忘、摘录、待发项和公开运行事件 |
| Claude Code 共用会话 | 在旧版对照配置上启用 `LINGNET_LEGACY_CLAUDE=1`，指向仍可派发的旧版回环入口 | React 通过原 API 使用同一套 Claude Code 会话、发件箱、供应偏好和原生工作目录。旧版 worker 负责执行，Vue 与 React 可在同一会话交替发送。此模式供本机使用 |
| 独立 harness 预览 | `LINGNET_NATIVE=1`，为启用的运行器设置 `*_EXECUTABLE` 和 `*_HOME`，前缀为 `LINGNET_CODEX`、`LINGNET_CLAUDE` 或 `LINGNET_DSH` | 可运行独立会话并发送图片和 UTF-8 文件，Claude Code 还支持 PDF。配置目录须与现版独立并自行完成模型授权。工作目录默认 `~/.lingnet/workspace`，可由 `LINGNET_WORKDIR` 指定。此模式使用 `native.sqlite` |

Codex 预览使用只读沙箱，Claude Code 预览关闭工具。DSH 以 ACP 模式启动，使用只读文件策略并拒绝提权请求。原生模式单附件最多 5 MiB，每条消息最多 10 个附件、合计 16 MiB，内联文本附件合计最多 128 KiB。DSH 用本机文件传递其他格式和超出内联上限的文本。磁盘工作区把副本按会话和摘要保存在 `dsh-attachments`。备份保留原件及引用索引，恢复后续问会重建缺失副本，并把迁移后的目录告诉 DSH。已有磁盘副本的旧引用可在备份时按会话归属与原件摘要补建索引。更早的已清理临时引用仍需原路径或重新附加原件。`*_EXECUTABLE` 指向真实程序或 Node 入口文件。Windows 可直接指定 `.exe`，npm 安装的 DSH 可指定包内 `lib/bin.js`。用相应的 `*_ENV_` 前缀传入运行器环境变量，例如 `LINGNET_DSH_ENV_DEEPSEEK_BASE_URL`。凭据从各自授权环境注入。

各运行器的 `*_MODEL` 设置默认模型，`*_MODELS` 设置逗号分隔的可选模型。请填写当前运行器和供应实际支持的模型。分组设置影响新会话，已入队消息保留提交时的模型。模型不存在或额度暂不可用时原任务退避，可由用户显式换至同一运行器的其他已配置模型继续。

同一运行器可配置多套供应。例如 `LINGNET_CODEX_SUPPLIERS=[{"id":"backup","label":"备用供应"}]`。该供应使用 `LINGNET_CODEX_SUPPLIER_BACKUP_HOME` 指定独立授权与原生会话目录。可用同前缀的 `_MODEL`、`_MODELS`、`_EFFORTS`、`_MODEL_EFFORTS` 和 `_ENV_*` 设置模型、档位和子进程环境。主供应继续使用 `LINGNET_CODEX_*`，各供应共用配置的运行器程序。Claude Code 和 DSH 使用对应运行器前缀。

会话供应设置影响后续投递，已入队消息保留原供应。跨供应时用近期历史在新授权目录开启原生线程，网页仍显示同一会话。模型或额度受阻的消息也可显式换供应续接。输入框可刷新选中供应的模型能力，刷新沿用运行器探测协议，不发送提示词。

设置 `LINGNET_CODEX_COMBINATION='{"gpt-5.4":["default","backup"]}'` 后，会话可选「组合供应」。每个模型依配置顺序选择可用供应，同一会话和模型优先沿用上次实际供应。已确认额度耗尽时切到支持原模型与思考强度的下一供应，原请求、附件和近期进度随新线程继续。普通 429、认证或网络错误沿原供应重试。已耗尽供应冷却至少五分钟，全部候选冷却时保留任务等待重试。Claude Code 和 DSH 使用其对应的配置前缀。

原生工作区的「组合供应设置」可按运行器调整默认模型和每个模型的供应顺序。宿主工作区由节点管理员保存。环境路由和旧版候选提供初始值，保存后的设置随工作区持久化并在重启后生效。同一面板可导出或导入搭配文件，用于换机与备份；文件只含模型和供应顺序，不含供应密钥，本机未安装的运行器或不可用的供应会在导入时跳过并提示原因。修复路由会唤醒受模型或额度阻塞的任务，继续按队列顺序投递。供应的授权目录和凭据仍按运行器配置管理。

已接入额度快照的供应会在「供应额度」显示有余量、已耗尽或未知。所有供应都耗尽时，原任务等待并继续检查。只有晚于运行失败的可用快照能提前解除冷却。未配置额度源时，按运行器回执和冷却时间重试。

额度源可通过 `LINGNET_QUOTA_URL` 指向回环 HTTP 快照接口，例如 `http://127.0.0.1:8780/api/lingnet/admin/combos/channels/{resource}/quota`。用 `LINGNET_QUOTA_MAPPING='{"codex":{"default":"account:codex","backup":"gateway-id"}}'` 将实际供应映射到额度资源。服务端从 `LINGNET_QUOTA_TOKEN` 读取令牌，`LINGNET_QUOTA_POLL_MS` 默认 30000 毫秒。

CodeYun 接管候选按原资源 ID 直接读取宿主的余额、额度和历史。原搭配新增或停用供应时，额度读取沿用当前绑定。ChatGPT 额度须匹配两代实际登录账号，失去匹配时服务端清除原额度缓存。显式配置的额度接口继续优先使用。

迁移旧组合时，设置 `LINGNET_LEGACY_URL` 和 `LINGNET_LEGACY_TOKEN`，并准备独立运行器的供应配置。映射 JSON 按运行器把旧资源编号对应到新供应，例如 `{"codex":{"account:codex":"default","gateway-old":"backup"}}`。

```powershell
npm run recovery -- audit-legacy-combinations
npm run recovery -- stage-legacy-combinations <mapping.json> <new-candidate.json>
npm run recovery -- verify-legacy-combinations <candidate.json>
```

迁移读取旧版有效候选和默认模型，核对目标模型目录并复读源配置。未映射的有效供应会阻止生成，报告同时列出原宿主 AI 搭配列、未支持的执行器和没有兼容候选的模型。API 和 OpenCode 由 CodeYun 原搭配入口提供。候选只保存会话路由、源摘要和差异。隔离启动时用 `LINGNET_COMBINATION_FILE` 指向候选，同一运行器只配置一种组合来源。需要实时额度的实例另行配置快照接口。

批量会话迁移可追加 `--supplier-mapping <mapping.json> --combinations <candidate.json>`。候选对账会话的固定供应，以及当前组合模型的上次实际供应和下次供应，保持原生线程接管独立审核。会话使用组合供应时，可在输入区安排「下次供应」。该选择由下一轮领取，当前轮自动换供应时仍会保留它。

`LINGNET_WORKDIRS` 是额外工作目录的绝对路径 JSON 数组，填写实际路径，不填符号链接或联接。分组可设新会话默认目录，草稿可覆盖；第一条消息入队即固定目录，移组、改默认目录、重启或换原生线程均不改目录。配置变更时应保留仍有会话使用的旧目录。固定目录不存在或被重定向时，原任务等待并自动重试，不在其他目录执行。

另可用 `LINGNET_WORKDIR_ROOTS` 指定允许浏览和选作工作目录的绝对路径 JSON 数组。未配置时只保留精确目录选项。配置后的目录名对工作区用户可见，只开放可共享的工程根。浏览支持面包屑和本层筛选，不列文件、不跟随链接。根目录或其子目录被移除后，固定在该目录的任务继续等待。

工程快捷入口从 `LINGNET_PROJECT_ROOTS` 发现直属 Git 工程，默认使用工作目录浏览根。扫描根和返回的实际路径都必须处在浏览范围内，只收录具有 `.git` 目录的工程。快捷入口按实际路径去重，也可在目录选择器中粘贴完整路径跳转。

会话文件默认关闭。用 `LINGNET_DOCUMENT_ROOTS` 指定可收录文件的绝对目录 JSON 数组，仅配置需要共享的目录。宿主模式只对节点管理员开放；独立模式只用于本机回环，不对外代理。收录按账号和会话隔离，移除只删除引用。会话文件面板只下载本人已收录的普通文件，并重新检查根、节点数据目录、运行器授权目录、凭据文件和链接限制。LingNet 快照保存引用，不复制原文件。

同一配置也启用已保存助手回复中的本机文件。链接、图片和带文件扩展名的行内代码经该消息及同一文件权限校验。图片支持 PNG、JPEG、GIF 和 WebP 内嵌及重试，常见文本以纯文本预览。PDF 由浏览器在新标签预览，另有下载入口；其他文件仅下载。只读恢复候选可验证历史链接。

宿主可用 `LINGNET_REPLY_WEB_ROUTES='[{"source":"http://localhost:5100","from":"/reports","to":"/published","images":true}]'` 将助手回复中的本机网页链接转为当前宿主路径。按精确源和最长前缀匹配，保留查询和片段；宿主须已提供目标路径。只有标记 `images` 的路径可加载常见图片。未配置的回环链接保留文字，不访问浏览器所在设备的回环服务；独立模式沿用本机链接。映射不新增网络代理，不能指向 API 或灵网挂载路径。

发件箱支持暂停、恢复和排序；定时项可由接口或迁移带入，界面按计划时间显示。只改尚未开始投递的消息。浏览器在编辑期间续期保护，异常关闭后保护自然过期，队列按原内容继续。暂停和定时跨服务重启保留；继续队列不会越过尚未完成的任务，也不会跳过模型故障的退避。

支持引导的轮次可从发件箱选择「引导」，或在桌面用 Ctrl／⌘+Enter 发出本条。`LINGNET_CODEX_STEERING=1` 让普通 Codex 轮次使用 App Server，`LINGNET_CLAUDE_STEERING=1` 让 Claude Code 使用带用户消息回显的流式输入。引导沿用当前轮次的运行设置。明确拒绝时保留普通排队，回执丢失时进入待核对。已确认引导与附件写入会话历史，换线程续流时按发送顺序随原请求交接。宿主工具审批轮次由发起管理员提交引导。

运行器无法追加时，可选择「中断并引导」。原轮退出后优先发送选中的消息，发件箱的暂停和控制项继续约束普通消息。若服务在确认退出前重启，先核对原轮。已确认退出的优先引导会在重启后继续派发。

队列可插入暂停器和模型切换。控制项只在到达队首时生效，不发给模型。暂停器可手动解除或预约继续；模型切换作用于同一供应的后续未投递消息及会话默认设置。控制项可以排序，也使用编辑保护。

原生会话至少有 5 条可排序消息时，可在发件箱右键菜单选择「AI 排程」，由 AI 分析并直接重排；结果在队列上方显示，可收起。分析是一次独立运行，不向原会话插入消息，也不暂停正常投递。应用时重新检查编辑权限；已开始投递、正在编辑、已改动及分析后新增的项保留原位置，不跨暂停、控制或定时项。已应用的顺序会保留。

原生会话可在队列右键菜单开启「AI 调度」。队首同一段有至少 2 条可排序消息时，系统在投递前生成并应用排序；当前轮次运行时也可提前分析。「AI 排程」与「AI 调度」均参考本会话最近 8 条已记录的对话文字，每条最多取前 700 字符。期间只等待该会话，失败时恢复原顺序投递，同一批次不会反复请求。设置跨重启保留；暂停或关闭「AI 调度」可取消运行中的自动计划。

计划可把队首屏障之前的独立消息改写成一条可单独执行的任务，投递到同组子会话。预览可核对合并正文，子会话可展开原消息。附件、评论、投递设置与请求回执在同一事务内转移。原会话暂停时，新分支同样暂停，须分别恢复。如果队列变动、投递设置不一致或合并附件超出单条限制，整组跳过。

会话内的消息评论可添加、编辑、删除和打标签。排队评论在当条投递成功后按消息 ID 转入历史；评论与正文隔离，运行器不会收到评论。评论遵循会话分组权限，归档后只读。

历史消息可填写评价、问题标记、范围、类别、问题说明和期望结果。提问可标为问题线索，回复可标为不满意。同一消息的同类标记只保留一条，后续可编辑或删除。

首次保存历史评论时会记录当时的消息和相邻对话。排队评论在送达时记录上下文。可以在评论或「评论收藏」中展开查看，或按当前筛选下载 JSONL。导出按分组读权限读取同一数据快照。

在「评论收藏」里可以维护类别和批量替换标签。宿主工作区的类别由超级管理员管理，类别可改名、停用和重新启用。旧反馈仍按原类别 ID 关联。标签替换和去重只作用于当前账号有编辑权限的分组。

消息上的星标用于单条收藏。「评论收藏」可跨会话按类型、运行器、角色、标签和关键词检索，并跳回原消息。分组读者可查看，编辑者可增删收藏。

用 `LINGNET_CODEX_EFFORTS`、`LINGNET_CLAUDE_EFFORTS`、`LINGNET_DSH_EFFORTS` 分别配置逗号分隔的思考强度。新会话只在创建时继承分组默认值，可单独修改会话默认值或覆盖本条。消息入队后固定强度；队列中的切换项到达队首才更新会话和后方未投递的继承项，不覆盖单条设置。重启或换线程保留原强度；被拒绝时可改用运行器默认值重试。旧轮次接管演练要求隔离运行器也配置记录中的强度。

可用各运行器的 `*_MODEL_EFFORTS` 覆盖某个模型的档位，例如 `{"model-a":["low","high"],"model-b":[]}`；模型须先列入该运行器的模型目录，空列表表示只用默认。直接切换模型会清除不兼容的会话默认强度，不改动已经提交的消息。DSH 还会读取 ACP 回报的档位，并与已配置的限制取交集。`LINGNET_DSH_DISCOVER=1` 会在启动时以隔离配置限时探测前 12 个已配置模型，探测不发送提示词；未开启时则随实际运行更新目录。探测结果只保存在当前进程内。

`LINGNET_CODEX_DISCOVER=1` 在启动时从隔离配置目录调用 [Codex App Server 的 `model/list`](https://learn.chatgpt.com/docs/app-server)，限时读取目录，不创建对话、不发送提示词。只补充已配置模型的档位，并遵守已有强度限制；未命中目录的模型保留手工配置。目录可能来自 CLI 内置或缓存数据，不能证明当前账号的模型使用权限。

`LINGNET_CLAUDE_DISCOVER=1` 通过 Claude Code CLI 的初始化读取 [模型能力](https://code.claude.com/docs/en/agent-sdk/typescript#modelinfo)，匹配已经配置的别名和具体模型 ID。探测关闭工具、MCP 和会话持久化，不发送提示词；旧 CLI 不支持时、读取失败时或模型未出现在目录时，保留手工配置。

独立运行器的回复保留原生 token 统计。Codex CLI 0.166.0 的续接完成事件包含会话累计计数，使用上一次可核实的累计值计算本轮差额。启动中断或用量缺报后，恢复出两次连续的计量才计算差额。Claude Code 的缓存读写计入输入合计。新会话首轮可显示 CLI 美元预估，续接时的累计金额留给会话级结算。

DSH 上报的上下文窗口占用在运行中显示，并随答复保存；它不计入单轮输入。运行器没上报窗口容量时，界面标为未知。

原生工具事件按消息展示最近 24 项，只记录工具类型或名称及状态，不保存工具参数和输出。Codex 原生子代理事件驱动现有子代理面板，显示最近 24 个有记录的子代理。运行结束后，缺少终态证据的记录标为结果或状态未确认。这两项只观察运行，不改变工具权限，不代替人工审批。

普通断流默认每隔 60 秒重试原生线程，最多重试同一线程 3 次；随后带原请求、附件和近期进度开新线程，换线程次数不设上限。原生上下文失效时可直接换线程；授权、额度或运行器占用异常进入退避等待。网页始终展示同一会话，后续消息按序排队。重启从已落盘的投递或答复检查点续跑；同一个数据目录只允许一个原生调度器。手动停止或移除队列项会停止相应恢复。网页会话归档后保留原有队列和分组权限，可以在归档中继续提问。从备份打开的恢复副本不会自动发送。

Codex 默认使用只读沙箱。独立原生模式设置 `LINGNET_CODEX_WORKSPACE_WRITE=1` 后，可为单条消息选择「工作区可写」。权限在入队时固定，重启和续流沿用。关闭可写功能后，已入队的可写消息等待恢复。宿主原生模式的基础沙箱为只读。旧版检查点明确记录的 Codex 权限须由隔离运行器支持，演练才会启动。

独立原生模式可设置 `LINGNET_CODEX_APPROVALS=1`，通过 Codex App Server 在对话中查看并逐次处理命令和补丁审批。每次确认绑定原生线程、轮次和工具请求。续流沿用原审批模式，挂起的请求会随该轮结束或取消而失效。

启用 Codex App Server 后，可为单条消息打开计划模式，原生提问会在同一会话等待回答。支持选择项、自定义答复、密码字段和跳过。排队项续流时保留计划模式，后续未选择计划模式的消息按默认模式运行。

独立原生模式可设置 `LINGNET_CLAUDE_APPROVALS=1`，用支持 `--restricted` 和 `manual` 模式的 Claude CLI 开放工作目录内的文件工具。需要确认时，在对话中核对工具和完整参数后拒绝或允许本次。等待确认期间不触发无输出续流。停止、CLI 撤销请求或进程重启会让旧审批失效。已开始的待办续流时沿用原审批模式，关闭配置后等待恢复。

独立原生模式设置 `LINGNET_DSH_APPROVALS=1` 后，DSH 以只读预设启动，并通过相同的审批界面处理工作目录内 `write` 和 `edit` 的单次 `workspace-write` 请求。审批模式随已开始的任务续流，挂起的请求在停止或进程结束后失效。

宿主原生模式下，`LINGNET_CODEX_APPROVALS=1` 开放 Codex 的单条计划模式。单独启用计划模式时，读者可查看提问，编辑者可回答，运行使用只读沙箱并自动拒绝工具审批请求。

同时启用 `LINGNET_HOST_TOOL_APPROVALS=1` 和对应运行器的审批设置后，宿主管理员可逐条启用 Codex、Claude Code 或 DSH 审批。私人分组只允许发起管理员查看和处理本轮请求，并在请求完成前锁定共享范围。管理员在共享分组开启本条审批时，当前读者可查看，当前编辑者和管理者可决定，服务逐次复核权限。共享选择与任务一同保存，部署关闭审批后原任务进入续流等待。

独立环境用 `LINGNET_THREAD_RETRIES`、`LINGNET_RETRY_DELAY_MS` 和 `LINGNET_IDLE_TIMEOUT_MS` 配置同线程重试次数、间隔和无输出超时。断网或供应商不可用时仍保留待办，须等本机服务和供应商可用后才能真正继续。

## 备份与回滚演练

```powershell
npm run recovery -- backup native <现有数据目录> <新备份目录>
npm run recovery -- verify <备份目录>
npm run recovery -- restore <备份目录> <新演练目录>
```

演示库把 `native` 改为 `demo`。两个输出目录都必须尚不存在。备份使用 SQLite 在线快照，校验 SHA-256、数据库完整性和外键；包含服务器已落盘的会话、附件、队列、回执、用量及活动记录。它不包含浏览器本地草稿、harness 的原生历史、账号配置或工作目录，也不能导入旧版灵网。

演练启动前设置 `LINGNET_DATA_DIR` 指向新目录、`LINGNET_RECOVERY=1` 和空闲的 `LINGNET_PORT`，原生库另设 `LINGNET_NATIVE=1`（只选库，不启动 harness）。运行 `npm run server`，在浏览器检查会话、附件和待确认队列。恢复副本里的未结发送会隔离为「待确认」，启动时不会重发。结束演练只需停止这个预览进程，原目录和原服务保持不变。

原生备份中的 Goal 定时续跑也会暂停。恢复副本接管时，目标面板显示「恢复备份后续跑待确认」。确认原 Codex 线程和工作目录已接入后，点击「恢复目标」，由运行器核对目标状态再派发。

### 旧版历史迁移预演

在隔离终端设置旧版回环地址 `LINGNET_LEGACY_URL` 与授权管理令牌 `LINGNET_LEGACY_TOKEN`，运行：

```powershell
npm run recovery -- stage-legacy-history codex <旧会话ID> <全新候选目录>
npm run recovery -- verify-legacy-history <候选目录>
```

命令只读旧版公开接口，逐页读取并复核记录（含跨原生线程的历史），复制图片和附件，并记录数据与附件的 SHA-256。活动、未完成投递、历史缺口、源变动或附件读取失败会拒绝生成候选。这是单会话稳定性复核，不是跨会话或旧库原子快照。

用本节的恢复预览启动候选：清除旧版对照和宿主核验环境变量，设置 `LINGNET_NATIVE=0`。候选库禁止写模式；只在本机核对，不接入宿主。此步骤不迁移队列、权限、私人卡片、评论、其他工具事件或可接续的原生状态，不能用于切换。

全量迁移前可运行 `npm run recovery -- audit-legacy-migration <旧版Python> <旧版数据目录>`。命令用旧版管理员权限读取全部目录、运行器活动及两轮只读投递快照。`ready` 和 `blocked` 只描述会话，`unassignedRuntimes` 列出尚未分配会话的任务，`scopeWithinBatchLimit` 表示目录条数满足全量封存上限。共用原生记录时，传入 `--shared-active-audit <另一节点同轮报告.json>`，旧格式报告须重跑。`fullDirectoryPreflightClear` 只表示本次预检未发现阻断，不替代停写或封存验收。

`npm run recovery -- audit-legacy-private-scope <旧版Python> <旧版数据目录>` 只读统计备忘、摘录、文件引用及涉及范围，不输出正文或路径。加 `--compare <全量目录候选> <权限映射.json>` 检查漏选账号、会话和目录外记录；有缺口时以非零退出，并在报告中列出有限的定位样本。运行中的清点不能替代停写复核。

全量会话验收需在旧灵网及共享运行器停止写入的窗口完成。确认交叉清点无待核项后运行 `npm run recovery -- stage-legacy-directory <全新批量候选目录> --delivery-python <旧版Python> --delivery-data <旧版数据目录>`。命令从第一次超管目录直接选取全部会话，包含归档页、空分组和持久投递快照，无需手工维护选择文件。它拒绝目录漂移和仍在运行的旧任务（含未分配会话 ID），不负责停写或切换宿主。已有的显式选择文件仍可用 `stage-legacy-batch` 加 `--complete-directory --all-folders --include-outbox` 和同一套投递快照参数；缺项和多项均拒绝。

从已验证停写的副本封存时，给全量命令追加 `--stopped-source`。HTTP 镜像和只读投递导出必须来自同一副本，完整接管验封也须提供该镜像和投递快照。一代队列可保留原本未暂停的状态，二代候选中的待发项仍进入待核对，核对回执并放行队列后才能派发。

批量对账时先在 `selection.json` 中列出会话，例如 `[{"ai":"codex","id":"parent-id"},{"ai":"codex","id":"child-id"}]`。子会话须连同父会话选择。运行 `npm run recovery -- stage-legacy-batch selection.json <全新候选目录>`，再用 `verify-legacy-history` 验封。批量候选保留目录顺序、归档、父子关系、旧消息 ID 映射和普通评论的正文、标签与时间。分组 ACL 随清单验封，后续可用于宿主演练。目录、权限、历史或评论变动会让候选生成失败。每批最多 4096 个会话，选择文件最多 1 MiB；超过 1024 条投递须使用已更新的旧版导出 CLI，仍以一份旧版快照封存。单会话最多 128 MiB，其中评论导出最多 16 MiB，合计最多 8 GiB。

批量候选同时导入收藏。旧版 `GET /favorites?detail=true` 提供原始时间和角色。仅支持 ID 列表的旧服务仍可迁移收藏，未提供的日期留空并计入清单。收藏变化或无法关联原消息时终止封存。

反馈迁移保留评价、标记、范围、类别及名称、问题说明、期望结果、派生引用和旧版已保存的上下文。批量候选也保留反馈类别目录，包括名称、说明、顺序和停用状态。

目录对照按旧版的终端、网页、自动、归档顺序去重。批量候选保留终端和自动记录的分组类型，随宿主权限候选封存。可读取转录和来源，不能把这些记录当作网页会话重新投递或原生接管。此流程不连接、控制或迁移实时 iTerm2 标签。

原生模式可另设 `LINGNET_TERMINAL_CLAUDE_HOME` 为交互式 Claude Code 配置目录的绝对路径。会话列表显示活跃的终端和自动进程，支持只读翻页。macOS 按 iTerm2 标签顺序显示可定位的会话，并提供自动刷新的终端屏幕。同一标签更换原生线程时，会话地址沿用标签编号，可连续翻阅运行期间观察到的各线程。工作区备份保留线程映射，转录文件仍从 Claude 配置目录读取。宿主的本机终端仍需管理员权限。CodeYun 接管候选在沿用一代 Claude 目录时保留旧自动会话地址及访问范围，启动后从该目录补录离线期间已完成的会话。归属网页会话的原生线程按网页分组权限访问。

已观察的 iTerm2 标签关闭后，可从 `iTerm2 归档` 或原会话链接只读打开，支持按标签标题、工作目录和任一已记录的原生线程编号筛选。旧工作区仅存线程映射时，归档标题回退到最后记录的线程编号。宿主归档同样仅管理员可见。

在使用磁盘工作区的 macOS 原生模式同时设置 `LINGNET_TERMINAL_INPUT=1`，可在 iTerm2 屏幕面板发送文本、仅粘贴或发送按键。输入前核对 Claude Code 仍在目标标签的前台进程组。已送达的请求可安全重查，明确未送达的请求可沿用编号重试，送达不明时先在面板核对。从备份恢复时，快照里发到一半的输入直接进入待核对。宿主写入需要管理员身份。

同一面板可直接发送、仅粘贴或排队发送 PNG、JPEG、WebP 和 GIF。正文里的 `[Image #n]` 按选图顺序定位，未引用的图片追加在正文后。发件箱按标签排队，在 Claude 空闲且上轮结束时派发，明确未送达会继续重试，等待转录确认超时则进入待核对。工作区备份保留队列图片字节，恢复的未结队列先待核对，再由操作者放行。

设置 `LINGNET_TERMINAL_AUTO_RECOVERY=1` 可为这些 iTerm2 标签接管 Claude API 失败后的续流。次数和间隔沿用 `LINGNET_THREAD_RETRIES` 与 `LINGNET_RETRY_DELAY_MS`。同一线程重试用尽后，在原标签执行换新，观察到空白的新线程后发送原请求、转录中可恢复的图片和近期进度。原图随续流状态落盘，新线程的转录需确认收到图片。后续失败继续走同一流程，续流期间发件箱等待。已运行旧终端续流钩子的标签应由单一续流程序接管。备份恢复的续流操作先进入待核对。

在 macOS 本机新开的空闲 iTerm2 标签中运行 `npm run test:iterm2 -- --isolated-tab`。探针通过临时回环服务和隔离身份核对读屏、模型控制、粘贴防重与队列确认。随后写入合成故障转录，核对同一标签实际收到一次 `/clear` 和一次续流提交，并能读回两条线程的历史。探针还核对 PNG 上传的原字节、图片路径在前后文之间的顺序及重复请求的去重。成功输出 `iterm2-os-adapter`、`recoveryHandoff: true` 和 `imagePathOnce: true`。真实 Claude 进程读取附件仍需实机验收。

需要对账待发队列时，在批量命令末尾加 `--include-outbox`。有未完成任务的旧会话须先暂停投递。候选保留待发项顺序、原状态、定时、附件、评论、控制项和续流摘要。带迁移详情的旧服务同时提供队列请求 ID 和原设置。候选队列始终只读，可进入宿主权限映射演练。切换前仍须单独核对投递回执和续接状态。

旧进程尚未开放迁移回执接口时，为 `stage-legacy-batch` 指定 `--include-outbox --delivery-python <旧版 Python 绝对路径> --delivery-data <旧数据目录绝对路径>`。迁移命令会调用旧版 `export-session-delivery`，在读取历史前后核对节点身份、持久快照和实时队列，候选清单记录快照摘要。迁移时，旧会话须空闲，待投递队列须已暂停。

发件箱迁移同时恢复旧版自动排程开关和排程模型设置。排程指定了旧供应时，使用 `--supplier-mapping` 与 `--combinations` 映射到目标运行器，候选保留源队列的暂停状态。

旧目录中已登记但尚未生成原生记录的网页会话，在登记、队列和回执均可核实时保留为空会话。候选清单注明原生记录缺失的登记，已有运行或投递证据的历史缺失仍会阻止封存。

支持检查点导出的旧服务还会保留未完成轮次的原请求、附件、运行编号和交付证据。恢复演练中的「旧版续流检查点」展示待核对、续接原线程、换线程续流或重试原请求，并可查看演练提示。旧版明确中断的轮次等待继续请求。

### 原生 CLI 续接演练

对完成账号映射和验封的候选，可运行 `npm run recovery -- rehearse-legacy-native <权限候选目录> <ai> <会话ID>`。使用已配置模型和工作目录的独立 Codex、Claude Code 或 DSH 目录。续接原线程时，该目录须预先包含对应的原生记录副本。命令只运行选中的检查点，在独立目录内追加演练回执，并拒绝重复启动同一轮。检查点要求待核对时不会调用模型。执行结果供人工验收，候选库保持只读。

候选保留并展示旧会话保存的运行权限。隔离 CLI 按检查点自身的权限演练。Codex 或 DSH 完全访问及 Claude Code 原生权限档位要求 `LINGNET_LEGACY_NATIVE_PERMISSION` 与检查点一致，并用 `LINGNET_LEGACY_NATIVE_WORKDIR` 指定独立运行器配置目录内的演练子目录。所用档位写入演练回执。

### 宿主账号映射演练

核对源和目标账号后，准备映射 JSON。示例中的端口和账号均是隔离预演占位：

```json
{
  "target": {"issuer":"codeyun","verifier":"http://127.0.0.1:19081/api/lingnet-host/preview-identity","origin":"http://127.0.0.1:19082"},
  "accounts": [{"source":"old-owner","target":"new-owner"}],
  "superuserOnly": ["history"]
}
```

运行 `npm run recovery -- stage-legacy-acl <批量候选目录> mapping.json <全新映射目录>`，再用 `verify-legacy-acl` 验封。每个旧 ACL 账号都须一对一映射。源 CodeYun 证明默认分组沿用宿主准入时，同宿主迁移保留默认管理权限。显式空名单只对超管可见。缺少权限证据的分组须列入 `superuserOnly`。旧版 CLI 的 `list-folder-access-modes` 可从已初始化的数据目录只读核对分组是否配置过名单。

`stage-legacy-folders <新目录>` 可单独封存所有网页分组及 ACL，供只读切换核对。迁移会话历史时可给 `stage-legacy-batch` 加 `--all-folders`，一并保留空分组、排序、默认运行器、显示数量，以及各运行器的供应、模型、思考强度和权限。分组管理员可在分组设置或草稿中修改当前运行器的默认值。已有会话和已入队消息保留原配置。旧供应按运行器的资源映射解析。运行权限由宿主配置和账号共同决定，已迁入的档位暂不可用时会提示明确选择。较早的候选记录范围较窄，重新封存时读取旧端原值。

已接管的 CodeYun 工作区可用 `uv run python scripts/runtime/lingnet_cutover.py audit-folder-defaults` 核对一代遗漏的分组设置。加 `--stage` 会为新版接管进程准备补迁凭据。程序核对原停写实例、接管批次和目录摘要，启动事务只补缺失值。工作区保留补迁基线供回切比较，二代已经保存或重置的字段以二代为准。

通过 `LINGNET_TARGET_ADMIN_TOKEN` 提供目标宿主超管凭据，运行 `npm run recovery -- audit-legacy-acl-accounts <批量候选目录> mapping.json` 可只读核验映射。CLI 通过绑定的回环 `preview-identity/accounts/{id}` 接口核对账号存在、启用状态及访问权限。`verified` 对应预演，`canonicalReady` 对应正式入口。结果也列出拥有全局管理权限的超管。给 `stage-legacy-acl` 加上 `--verify-target-accounts` 可在封存前执行同一检查，预演账号有缺失、停用或拒绝时退出。结果反映核验时的宿主状态。

迁移宿主账号的私有会话文件时，在 `mapping.json` 增加 `"privateDocuments":[{"source":"旧管理员ID","tokenEnv":"LINGNET_LEGACY_DOCUMENT_TOKEN_A","sessions":[{"ai":"codex","id":"所选会话ID"}]}]`。在 `accounts` 中明确映射该账号，用环境变量提供旧版账号登录凭据，并将 `LINGNET_LEGACY_URL` 指向采集批量候选时的同一个回环入口。早期不含来源入口的候选须重新采集。迁移复查账号身份和文件列表，只保存引用，不复制原文件。验封输出条数；配有 `LINGNET_DOCUMENT_ROOTS` 的宿主候选可由对应管理员只读核对和下载，下载仍检查实际路径。

迁移个人备忘和摘录时，在 `mapping.json` 增加 `"privateCards":[{"source":"旧账号ID","tokenEnv":"LINGNET_LEGACY_CARD_TOKEN_A","sessions":[{"ai":"codex","id":"所选会话ID"}]}]`。旧账号须列入 `accounts`，凭据可使用该账号本人的普通登录会话。迁移保留卡片顺序和完整摘录，原消息仍可用时保留跳转。

旧进程缺少卡片接口时，在 `privateCards` 中省略 `tokenEnv`，给 `stage-legacy-acl` 传入 `--cards-python <旧版 Python 绝对路径> --cards-data <旧数据目录绝对路径>`。命令使用 `LINGNET_LEGACY_TOKEN` 核对节点身份，封存前后复查只读快照。旧单机共用卡片以 `@standalone` 表示，由 `accounts` 明确指定接收账号。

以 `LINGNET_RECOVERY=1`、`LINGNET_NATIVE=0`、`LINGNET_ACL_REHEARSAL_ISSUER=codeyun`（CodeHub 用 `codehub`）运行；`LINGNET_DATA_DIR` 指向新映射目录，`LINGNET_HOST_VERIFY_URL` 与 `LINGNET_HOST_ORIGIN` 必须匹配映射表。仍用隔离 Vite 入口；宿主身份响应须包含相同 `issuer`。其他宿主用 `LINGNET_HOST_ISSUER_ORIGINS` 补充标识与生产 Origin，值为 JSON 对象，例如 `{"acme":"https://acme.example"}`；未配置时沿用 CodeYun 和 CodeHub 的默认地址，已配置的内置宿主也可覆盖。映射副本不可匿名预览或打开写模式，退出只需停止预演服务。

写入演练用 `npm run recovery -- stage-legacy-write-rehearsal <映射目录> <全新写入目录>`。批量采集时使用 `--include-outbox`，旧服务须支持所选会话的发件箱和运行请求回执导出。新副本沿用宿主绑定，设置 `LINGNET_DATA_DIR` 指向新目录、`LINGNET_RECOVERY=0`、`LINGNET_NATIVE=0` 和 `LINGNET_LEGACY_WRITE_REHEARSAL=1`。旧编号会拒绝作为新请求提交，包括旧队列已删除的项目。新编号可入队，演练进程禁止派发。回退时把隔离代理切回原只读副本。

原生接管演练在源端停止投递后执行 `npm run recovery -- stage-legacy-hosted-takeover <映射目录> <全新原生目录> --source-stopped`，并用 `verify-legacy-hosted-takeover <原生目录>` 验封。启动时沿用映射绑定，设置 `LINGNET_DATA_DIR` 指向新目录、`LINGNET_NATIVE=1`、`LINGNET_LEGACY_HOSTED_TAKEOVER=1`，关闭只读和写入演练模式。首次启动核对数据库摘要和回执，后续重启从该副本恢复。用户沿用旧会话 ID。

通过 `--runner-home` 保留停写镜像中的原生记录，并为候选配置独立的可写运行目录。验封时核对空闲 Codex、Claude Code 和 DSH 会话的原始记录及实际供应。首条续问需要时从封存副本恢复原生记录，再以原线程 ID 执行。候选报告 `threads.bound`、`threads.deferred` 和 `threads.unverified`，其中未核实的会话继续使用已导入历史。依赖按需恢复的候选须保留封存副本及其原路径。

Codex 撤回历史按分段编号和前段的字节截断位置验封。恢复按依赖顺序写入，最新分段最后发布。中断后复用已核对的文件。

生产二代已有会话时，用同一宿主停派后的 `backup native` 备份，追加 `--same-host-native-backup <备份目录>` 生成合并候选。工具保留已有二代的网页分组权限、历史、私人卡片、原生线程以及发件箱状态，分别报告一代与二代的数量和原二代备份摘要。重复的会话、分组、投递编号以及不一致的配置使生成失败。节点和终端工作区有自己的接管流程。生产仍须进行下面的旧版全量对账。

CodeYun 的 `uv run python -m scripts.runtime.lingnet_cutover` 可对 `legacy` 和 `native` 请求停派、读取状态和按编号解除停派。两个工作区都达到 `held` 后，用 `capture` 封存一代只读镜像和二代原生备份。正在结算的独立 worker、排程和写请求都会延后 `held`。运行进程或停派编号在封存期间变化时，捕获目录不会生成 `capture.json`。封存仍须完成下面的全量内容和权限对账。

CodeYun 可在同一停写窗口执行 `uv run python -m scripts.runtime.lingnet_cutover prepare <捕获目录> <新候选目录> --legacy-python <旧版Python> --mirror <回环镜像源站> --mapping <生产权限映射.json>`。命令读取二代现有运行配置，核验捕获的一代副本和二代备份，按同一宿主账号映射封存完整目录并生成合并候选。映射可分别用 `LINGNET_LEGACY_DOCUMENT_TOKEN_OWNER` 和 `LINGNET_LEGACY_CARD_TOKEN_OWNER` 读取本机超管的私人文件引用和卡片。供应映射和组合候选可通过 `--supplier-mapping`、`--combinations` 提供，需核验的在途会话可通过 `--native-checkpoints` 提供。目录、私人记录、账号准入、目标、规则及原二代备份全部对账通过后，`prepared.json` 记录捕获实例、备份和候选清单的摘要。生产运行期间的候选启动和公网验收仍属切换环节。

CodeYun 可先运行 `uv run python -m scripts.runtime.lingnet_cutover suppliers` 在回环预检原供应。正式 `prepare` 加上 `--reuse-suppliers` 时，自动将原资源 ID、模型目录和顺序用于历史线程验封，并在候选启动时加载同一档案。候选的 `supplier-profiles.json` 不含供应凭据，原 Key 在每轮执行时由宿主解析。Codex 官方供应须通过同一 ChatGPT 账号校验。

共享供应在原入口的「AI 搭配」修改。候选放行后，发件箱在派发前读取宿主最新组合，空闲时每三秒更新会话模型目录。已发出的轮次沿用原供应。读取失败时队列等待恢复。原搭配新增兼容的 API 供应时，候选按原资源 ID 为它建立隔离的原生目录。资源移出组合后，已固定使用该供应的会话仍可使用原目录续接，前提是资源与模型仍启用。官方账号继续使用已核验的本机登录。

`accounts <新输入目录>` 从 CodeYun 原入口复核同账号映射、分组权限和私人范围，输出 `mapping.json` 和镜像使用的 `accounts.json`。获得停写捕获后，`serve-mirror <捕获目录> <输入目录>/accounts.json` 可以在回环端口 `8796` 启动使用原宿主鉴权的只读镜像。最终 `prepare` 会按停写镜像再次对账。

CodeYun 的 `prepare --include-node` 在双方停派期间从一代回环管理入口复核节点身份、原令牌、配对通讯录、节点聊天及附件、任务归档。验封文件中记录摘要和计数。候选可用原节点凭据在隔离环境通过两个协议前缀读取归档，维持停派直到实时消息、文件和任务投递及入口路由都通过核验。

CodeYun 的节点候选沿用一代的 CodeYun 设备令牌校验。两种节点协议前缀均可通过 Bearer 或 `X-Device-Token` 提交设备令牌，由独立回环服务实时核验，设备令牌变更后无需修改二代配置。网页管理继续使用宿主账号。

大量历史可在停派前用旧版的 `stage-migration-mirror --online-preview --prepare-payload` 预复制。CodeYun 的 `estimate <目标目录> --reuse-from <预复制目录>` 报告旧版总量 `legacyBytes`、实际预计新写入量 `legacyCopyBytes` 和可复用的文件数量与字节。正式 `capture` 使用同一 `--reuse-from`，停派后重新估算。同卷且来源和缓存版本均未变化的文件可通过硬链接复用，其余文件及两个数据库重新复制。文件系统拒绝硬链接时会尝试复制原件。预复制目录只用于缓存文件。

CodeYun 的交接工具用 `arm <准备目录>` 复核候选工作区及两个来源的停派状态。独立运行 `uv run python -m scripts.runtime.run_lingnet --candidate` 后，用 `status candidate` 核对实例和停派编号。`promote --hold-id <候选号>` 切换原入口的读取，候选仍保持停派。验收通过后用 `open --hold-id <候选号>` 放行候选写入，两个来源继续停派。放行前可用 `abort --hold-id <候选号>` 让入口回到原二代，候选始终停派。放行后的回切需要先封存并核对新写入。候选需要由运行管理器持续保活，并保留验封目录及其封存来源。

放行后，CodeYun 原 AI 搭配、技能和记忆继续管理共享配置。管理权限沿用原入口，原会话的写请求仍由停派状态拦截。停派编号或验封摘要变化时，共享配置的写入随交接状态关闭。会话运行时读取原 Codex 和 Claude Code 的用户技能、常驻指令、已有记忆目录及开关，继续使用独立的授权和会话记录。

全量接管须在旧灵网和共享运行器停写后、首次启动前执行 `verify-legacy-hosted-takeover <原生目录> --complete-baseline <映射目录> <旧批量候选> --stopped-delivery <旧版Python> <迁移副本目录> --stopped-source <本机只读镜像HTTP地址>`。镜像独立运行，不调用旧版派发或恢复流程；副本清单将旧附件路径映射到副本。使用 `LINGNET_LEGACY_TOKEN` 提供旧版超管凭据。验封会拒绝普通旧服务入口。

`stoppedDeliveryMatches` 表示发件箱及回执对账通过；`stoppedSourceMatches` 表示会话目录、分组权限、分页原始转录、附件、会话设置和公开反馈对账通过。两者都应为 `true`；旧候选缺少新的源摘要或检测出变化时须重做候选。命令不会停止服务、建立镜像或证明停写。

旧版可用 `python -m lingnet --data-dir <旧节点目录> stage-migration-mirror <全新副本目录> --source-stopped --runner-home <旧运行器主目录>` 准备工作副本。副本含两库快照、上传附件及白名单内的 Codex、Claude Code、DSH 会话记录与索引，并保留记录时间。独立的 `DSH_HOME` 要另加 `--dsh-home <目录>`。命令保留节点 ID、生成副本专用令牌，不复制旧宿主认证、配对凭据或运行器配置；会话记录可能含敏感正文和工具输入，副本须存放在限制访问的目录。在线预演改用 `--online-preview`；LingNet 不接受在线副本用于停写验封。

容量预检用同一命令加 `--online-preview --dry-run`（替代 `--source-stopped`）。预检不创建副本。 `estimated_payload_bytes` 是白名单文件总量，`estimated_copy_bytes` 扣除本次预计可复用的文件，`payload_fits` 按预计新复制量和目标盘剩余空间比较。后续候选及文件系统开销需另计。停写状态由运行实例单独核验。

旧服务保留进程并进入停写时，可在复制命令追加 `--runtime-hold-port <回环端口> --runtime-hold-id <停写编号>`。命令在复制前后核对同一工作区、编号和实例。停写复制会在备份数据库前登记白名单文件，复制时核对原版本，发布前再检查文件集合。发现附件或运行器历史变化时取消发布。共享运行器目录须由所有写入方共同停写。

用 `python -m lingnet --data-dir <副本目录> serve-migration-mirror --port <回环端口>` 启动独立镜像。启动前将 `HOME` 与 Windows `USERPROFILE` 指向副本下的 `runner-home`，清除原运行器目录变量或改指向其对应子目录。没有旧账号视图的单机节点（包括旧 CodeHub 独立节点）用副本的 `admin-token` 鉴权。验封要求 `--stopped-delivery` 与 HTTP 镜像使用同一副本。

旧端按宿主账号授权时，启动镜像另加 `--host-identity <回环身份URL> --host-issuer codeyun|codehub --host-accounts <旧账号名单.json>`。账号名单取自停写前用旧超管读取的 `GET /api/lingnet/admin/sessions` 响应中的 `users` 数组。身份 URL 必须是老宿主已启用的 `/api/lingnet-host/preview-identity` 或 `/api/lingnet-host/production-identity`，宿主身份服务保持可用。镜像用旧宿主账号凭据核验请求，不接受副本管理令牌兜底。CodeYun 保留旧分组的账号和默认权限语义；账号型 CodeHub 源还须通过同一宿主的旧版 `admin-check`。

CodeYun 的停写镜像同时封存未归入网页分组的历史访问范围。拥有原灵网入口权限的账号可读取这批归档，网页分组仍按各自的权限名单核验。CodeYun 的生产 `prepare` 要求候选沿用已封存的归档访问范围。生产权限映射中的 `superuserOnly` 只列确实需要锁定的分组。

从归档输入新问题并提交时，二代同时恢复原会话和入队。同一会话编号、地址和历史继续使用。二代归档回到原有可编辑分组，一代无分组归档回到首个有编辑权限的网页分组。仅因一代归档产生的派发暂停会在无未决投递时解除，原来手动暂停或待核对的队列继续等待。底层运行器沿用已有线程绑定，缺少绑定时携带已迁入的历史启动。符合旧版历史边界和分组基线的续问可随已完成答复及待发队列回切。

停写验封还会从同一份迁移副本清点全部私人记录，要求 `stoppedPrivateScopeComplete: true`。有私人记录时必须再加 `--private-mapping <原权限映射.json>` 并提供所需凭据；本机卡片导出与清点都须返回与投递快照一致的副本标识，读取完私人数据后也会复核 HTTP 镜像未切换。`stoppedPrivateMatches: true` 表示正文和引用与封存一致，`stoppedPrivateScopeComplete` 表示无漏选账号会话，且条数与权限候选一致。

保存过的运行权限按原档位使用。Codex 只读可直接使用，其余档位须逐运行器通过 `LINGNET_LEGACY_HOSTED_PERMISSION_MODES` 明确开放，例如 `{"codex":["workspace-write","danger-full-access"]}`。固定工作目录须在目标运行器允许的根目录内。

旧发件箱从暂停状态接管。队首普通聊天消息的原编号与请求回执匹配、旧端没有提交记录，且会话没有未完成轮次时，可在「核对投递」恢复排队。恢复保留位置、附件、定时和暂停。在「核对投递」确认后才派发，旧编号继续防重。证据冲突及旧检查点留待核对。先前采集的候选若缺少投递编号的对应关系，须重采后才可恢复该消息。

同样可按序恢复定时暂停器、手动暂停器，以及改变模型和思考强度的控制项。暂停期间可连续恢复已证实的队首项。放行后按原顺序执行。定时暂停器到点出队，手动暂停器须明确解除。模型和思考强度可独立切回运行器默认值。

切换供应的控制项随 `--supplier-mapping` 和 `--combinations` 封存目标供应。执行时一起校验供应、模型、目录和权限。校验失败的控制项保留在队首，修正配置后可核对并重试。目录变化后，同一会话携带近期历史在新目录开启底层线程。

本副本产生的待确认投递支持按证据继续、保存已落盘答复或放弃。每次决策记录账号、时间和备注，手动暂停应由操作者另行解除。

采集过在途检查点时，可在 `stage-legacy-hosted-takeover` 加 `--native-checkpoints sessions.json`。文件列出要核验的 `{"ai":"codex","id":"会话编号"}` 或 Claude Code 会话。将运行器 HOME 指向独立的原生记录副本。候选核对旧投递回执、原始输入和同线程的重启续跑提示。文档核对附件说明，图片按原顺序核对来源路径或内嵌字节。核验成功后，可结算已保存的答复或继续原线程，并从历史下载采集时保存的原附件。证据不足的检查点保留待核。

接管 Codex 目标时，给同一命令加 `--goal-source <全量批次目录> <旧版Python> <停写副本目录>`，并把 `LINGNET_LEGACY_URL` 和 `LINGNET_LEGACY_TOKEN` 指向该副本的只读镜像。候选核对同一副本的投递摘要，并通过 Codex 接口逐个复核原线程、目标进度和续跑间隔。配置的目标运行目录应为独立的可写 Codex 副本。首次启动复核目标目录和进度。会话触发规则及其下次运行时间随候选封存，运行时由二代发件箱派发。

普通网页会话回滚先从已停写的 LingNet 工作区生成原生备份。保留原生进程时，给 `backup` 追加 `--runtime-hold-url <本机回环停写状态地址> --runtime-hold-id <编号>`。宿主鉴权令牌通过 `LINGNET_RUNTIME_HOLD_TOKEN` 提供。备份发布前复核同一数据库和停写实例。

生成备份后运行：

```text
npm run recovery -- export-legacy-web-rollback <映射目录> <旧批量候选> <原生备份> <会话清单.json> <回滚包.json> --source-stopped [--supplier-mapping <迁移时的供应映射.json>]
uv run python -m lingnet.web_session_rollback --data-dir <已停止的旧版副本> --target-stopped <回滚包.json>
```

第二条命令在旧版源码目录运行。导出核对 ACL 基线、原始批量清单和旧节点身份。完成轮和待发消息保留编号及附件。暂停和模型切换控制项按队列原顺序恢复，已执行或移除的控制项保留回执。含待发项的旧队列在导入后处于暂停状态。

需要回切原生线程时，在网页包选择文件中加入 `"nativeContinuity":true`，例如 `{"allWebChanges":true,"nativeContinuity":true}`。目录表以运行器为键，填入已存在的隔离一代运行目录，例如 `{"codex":"D:/isolated-return/codex"}`。归档续问等已有旧历史的会话，应使用包含停写时原始记录的旧目录副本。

```text
npm run recovery -- stage-legacy-web-native-rollback <原生备份> <回滚包.json> <旧版运行目录表.json> <原生清单.json> --source-stopped --acl <映射目录>
uv run python -m lingnet.web_session_rollback --data-dir <已停止的旧版副本> --target-stopped --native-manifest <原生清单.json> <回滚包.json>
```

生成清单沿用二代运行时的 `LINGNET_<运行器>[_SUPPLIER_<供应>]_HOME`。一代导入和启动时按目录表设置 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 或 `DSH_HOME`。清单绑定网页包字节摘要和原生备份，缺失已完成会话的线程、旧历史摘要变化或网页包改动都会中止导入。已有旧历史的会话需要迁移时封存的原始历史摘要。

停写后可为原生运行器单独准备回切记录。按二代运行时使用的 `LINGNET_<运行器>[_SUPPLIER_<供应>]_HOME` 配置来源，并提供已建好的独立旧版运行目录。

```text
npm run recovery -- stage-legacy-native-rollback <原生备份> <ai> <网页会话编号> <独立旧版运行目录> --source-stopped
```

宿主备份也需传入 `--acl <映射目录>`。命令从备份读取当前底层线程和已保存的历史线程，按各线程当时的实际供应查找原生记录。所有线程校验后才复制，当前线程最后落盘。返回网页会话、当前线程、历史线程、备份及文件摘要。再次执行可复用字节一致的记录，目录冲突时保留当前文件。

将命令的 JSON 输出保存为一代导入参数 `--native-report <报告.json>`。原网页地址保留，网页按顺序展示各线程的历史，运行器从当前线程续问。一代导入、启动和派发须使用同一独立运行目录，由 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 或 `DSH_HOME` 指定。导入核对文件摘要和已完成问答，已导入消息沿用回切包中的展示编号。发件箱派发前复核各历史线程及当前线程的已核对前缀。

全量封存的原生接管可用 `{"allWebChanges":true}` 从停写备份和 ACL 基线识别普通网页的会话、队列、分组、授权、私人备忘、摘录、文件引用、收藏、评论和反馈类别变更。私人内容写回原账号，文件引用保留路径、类型和名称，文件访问沿用旧宿主的检查。新增分组授权可另附 `accounts` 映射。终端与节点任务使用各自的回切流程。

全量回切同步触发规则增删改、待发项、完成轮次及有证据的取消回执，保留规则时钟和原投递编号。完成轮次仅恢复历史与回执，取消回执保留原请求的去重记录。旧端基线变化或投递状态未决时拒绝整包。

Codex、Claude Code 的收藏和正文评论保留消息编号、时间和上下文。待发评论保留在原队列项上。已送达的旧排队评论按已核验的完成轮绑定到该轮提问，并移除旧排队评论；用户删除过的评论仅移除旧记录。类别保留编号和排序，同包恢复的评论可引用新类别。涉及旧评论编号、私人账号、已脱离原消息的摘录或类别目录时，早期候选可能需要重新封存。会话库和反馈库在同一 SQLite 事务中更新，旧端基线或引用冲突时撤销整包。

会话名称、模型、思考强度、工作目录和运行权限可单独回切。改名需要原批次用只读投递快照封存旧版手动名称，并由支持改名回切的旧版导入器执行。供应变化需使用迁移时的映射。全量回切会独立恢复自动排程开关，核对旧版模型、思考强度和供应设置。新版开启的排程沿用旧版默认设置，旧端中断轮次和待发队列可保留原状。导入冲突会撤销整批，重复导入保持幂等。包内未决投递、缺少原始回执或执行记录的控制项，以及证据不足的附件会阻止整包导出。

有完整来源记录的排程分支按当前状态恢复。已完成分支保留正文，待发分支恢复为暂停队列。每条原提交和被再次派生的中间任务在各自会话保留防重回执，派生任务使用独立投递编号。导出核对各层原回执、正文和有序附件，导入核对旧队列原值及各回执指向的分支。旧记录缺少来源链时，整包校验失败。

既有网页分组之间移组时，选择所有移动或换父项的会话，并纳入受影响分组中新建的会话。原批次须覆盖受影响分组的全部网页成员及权限。导入会核对旧版的分组成员、父子关系、顺序和权限，再原子应用新的目录。归档既有会话时，导入以旧版原分组为基线，恢复归档标记及队列回执，并按最终目录放置仍活动的子会话。

分组设置回切使用对象格式的选择文件，例如 `{"sessions":[],"folders":["initial-web"],"folderOrder":true}`。可以单独选择空分组，也可以同时选择会话。既有分组的名称、会话排序、默认目录、显示数量、默认运行器和各运行器的供应、模型、思考强度与权限可随包回切。整体分组顺序需要原批次通过 `--all-folders` 封存完整顺序。旧版导入器核对所选分组的设置和授权基线。

删除已封存的既有网页分组也使用 `folders` 选择。导出自动纳入原组成员，以及移入后随组归档或在组内新建后归档的会话。旧版导入会核对完整成员，恢复历史及队列，应用移出和归档，再删除分组与其排序设置。删除可与剩余分组的重排同批导入。

分组授权回切使用 `folderAccess` 选择。新建分组使用 `folders` 选择，保留分组编号、当前默认设置、授权及组内会话。已封存的旧版与 LingNet 授权会用于核对账号对应关系。新增授权对象须在 `accounts` 中明确提供 `{"source":"旧版账号","target":"LingNet 账号"}`。旧端授权基线或新分组编号发生冲突时，整批撤销。

## 节点 v1 隔离互操作

节点协议默认关闭。设置独立的 `LINGNET_NODE_ID`、至少 32 字符的 `LINGNET_NODE_TOKEN`，即可在 `/api/lingnet` 和 `/api/device-agent` 读取节点身份与公开配置；可选 `LINGNET_NODE_NAME`。两个前缀都接受旧版设备令牌，不能用宿主网页登录代替它。服务仍绑定回环；预演只在隔离入口转发所需协议路径。

开启 `LINGNET_PEER_INBOX=1` 后才声明 `messages` 能力。收到的文本仅保存，不进入对话发件箱或启动运行器；发送方字段是旧协议的自报信息。相同发送方与消息 ID 的重复提交去重，不接受变更后的重复内容。管理端 `GET /api/peer-inbox` 要求宿主超管身份；独立预览需要单独配置 `LINGNET_PEER_INBOX_ADMIN_TOKEN`，不能复用节点令牌。

在隔离终端设置对方的 `LINGNET_PEER_TOKEN` 后可执行：

```powershell
npm run peer -- inspect <节点协议地址> <预期节点ID>
'preview note' | npm run peer -- send-text <节点协议地址> <预期节点ID> <固定消息ID>
npm run peer -- send-file <节点协议地址> <预期节点ID> <固定传输ID> <本机文件或目录> [附言]
npm run peer -- fetch-file <节点协议地址> <预期节点ID> <对端路径> <本机新文件>
npm run peer -- trash-file <节点协议地址> <预期节点ID> <对端路径>
npm run peer -- list-trash <节点协议地址> <预期节点ID>
npm run peer -- restore-file <节点协议地址> <预期节点ID> <记录ID>
```

非回环地址必须使用 HTTPS。发送方另设自己的 `LINGNET_NODE_ID`。发送时校验目标身份并拒绝跳转。文本正文从标准输入读取。

开启 `LINGNET_PEER_FILES=1` 后声明 `files` 能力。两个节点前缀都接受旧版分块推送。发送须指定一个由 8–64 个字母或数字组成的固定传输 ID。服务持久保存已收到的文件块，收齐后校验 SHA-256。接收中断时可再次发起同一传输。管理端使用 `GET /api/peer-inbox/transfers` 查看状态，用 `GET /api/peer-inbox/transfers/{id}/download` 下载校验完成的文件，两者沿用收件箱管理权限。

要允许对端主动取文件，设置 `LINGNET_PEER_SHARE_PATHS` 为本机共享绝对目录的 JSON 数组，例如 `["C:/LingNetShare"]`。两个节点前缀均支持文件信息、单层目录列表、分段读取和目录打包。链接解析结果也必须位于共享根内。目录发送和取回均使用 ZIP。取回时先按对端提供的 SHA-256 完整验收，再在本机发布新文件。

节点回收站单独使用 `LINGNET_PEER_TRASH_PATHS` 授权可移动的绝对目录。节点令牌持有者可在两个旧版协议前缀移入回收站、列出记录和恢复。文件和记录保存在授权根的 `.lingnet-trash`，位于同一文件系统。恢复时原位置须空出。浏览器入口位于已核验对端的通讯录「回收站」。

切换已有节点时，将 `LINGNET_PEER_LEGACY_TRASH_DIR` 指向旧节点数据目录里的 `trash`。先运行 `npm run recovery -- verify-legacy-trash`，核对可接入条数和待处理记录。命令只读，发现无法接入的记录时返回非零状态。启用后，旧记录原位读取和恢复，切换期间新记录沿用旧格式，回滚后旧版可继续处理。切换窗口只由当前入口执行移入和恢复。授权根中此前已存在的 LingNet 专用记录仍由 LingNet 提供。

验证真实旧版时，设置 `LINGNET_TEST_LEGACY_ROOT` 和 `LINGNET_TEST_LEGACY_PYTHON`，运行 `node --test tests/peer-legacy.test.ts`。

### 从 CLI 联系旧节点

对方须开启任务接待，并在节点清单声明 `turns`。提交和追加使用固定请求编号，收到断连或临时网关错误时复用同一编号。查询支持限时等待，超时后可继续凭原轮次编号查询。取消使用对方声明的 `cancel` 能力。

```powershell
'{"instruction":"汇总当前工程状态","request_type":"ask"}' | npm run peer -- submit-task <节点协议地址> <预期节点ID> <固定请求ID>
'{"instruction":"继续检查构建状态"}' | npm run peer -- submit-task <节点协议地址> <预期节点ID> <新的固定请求ID> <对端会话ID>
npm run peer -- task-list <节点协议地址> <预期节点ID> [条数]
npm run peer -- task-session <节点协议地址> <预期节点ID> <对端会话ID>
npm run peer -- task-status <节点协议地址> <预期节点ID> <对端轮次ID> [等待秒数]
npm run peer -- task-cancel <节点协议地址> <预期节点ID> <对端轮次ID>
```

逐条指定 `runtime`、`model` 或追加时使用 `steer`，需要目标节点声明对应能力。回归测试另设 `LINGNET_TEST_LEGACY_CODEX` 为真实 Codex 可执行文件，运行 `node --test tests/peer-tasks.test.ts`。

### 节点通讯录

设置 `LINGNET_PEER_DIRECTORY=1` 启用通讯录。独立模式使用 `LINGNET_PEER_INBOX_ADMIN_TOKEN` 解锁，宿主模式使用超管身份。可以添加地址和令牌、粘贴 `地址#令牌`、导入旧版配对 JSON、检查连接、编辑、移除以及给支持消息的节点发送文本。

设备设置可从通讯录打开，CodeYun 的二代入口也可直接打开 `#node`。设备名称、对外地址和资料随节点身份对外显示。暂停接待阻止新增接待请求，已接收的消息、文件和任务历史仍可查看。关闭文件共享限制对端主动读取，文件收件继续使用各自的配置。管理员可选择已配置的运行器和默认模型、按需显示或轮换灵网配对令牌。设置存于私有通讯录数据库，令牌在普通工作区备份之外。

在「更多设置」中可调整接待工作目录、无输出超时、角色与资料。每个新接待轮次保存提交时的设置，重试沿用该轮设置。清空目录或超时可使用服务默认值。宿主接管时会封存旧接待目录，目录授权只用于节点接待。

收件目录用于对端推送和主动取回的文件。接管时读取旧节点目录，独立运行也可用 `LINGNET_PEER_INBOX_DIR` 提供初始值。校验通过后文件以原名保存，冲突时追加序号。聊天保留原文件下载和本机保存位置，目录暂不可用时可重试保存已校验的取回文件。留空时仅保留聊天下载。目录所在文件系统需支持硬链接，收件确认会借此保留同名文件，并在回执中断后认出已经保存的文件。

在 CodeYun 节点接管模式中，管理员可用「在文件夹中显示」让宿主文件管理器定位原件。只有聊天下载记录的附件会先按消息保存一份本机副本。有其他任务占用宿主桌面时，可稍后重试。

系统通知沿用一代开关。在接收新文本、对端推送文件保存完成和设备委托任务结算时提醒。宿主 macOS 沿用原通知适配器，Windows 和通用平台沿用原平台行为。通知由宿主尽力交付，收件回执和任务结果按原流程保存。

由 CodeYun 托管时，设备管理员可以选择「重启服务」。重载只替换 HTTP/API 进程，不等待长轮次、终端任务或自动归档结束；执行中的轮次把原生线程检查点与进度写入数据库，新进程直接续接。期间接收的新消息留在发件箱，服务恢复后同步入队。二代服务沿用启动时验封的宿主配置，独立终端会话继续运行。宿主嵌入页在新进程恢复后续接当前账号连接。前端发布按请求读取 `live-web.json` 的已验封摘要，只切换静态目录，不重启 API；只有运行器、供应或后端代码变化才需要重载服务。

节点接待权限与网页会话权限各自配置。Codex 的默认接待档位为只读。宿主启用 `LINGNET_PEER_CODEX_WORKSPACE_WRITE=1` 后，设备管理员可选「允许编辑」，写入限于接待工作目录，网络和临时目录写入受沙箱限制。新接待轮次保存提交时的权限。迁移来的权限档位若未开放，设备页会保留旧值并显示原因，历史回执仍可查询。

支持任务协议的节点提供「节点任务」入口，可打开已有会话、提交新任务、追加、查看状态和回复。对端声明相应能力时还可逐条选择运行器与模型、引导或取消。浏览器同一标签页重试相同任务时复用未确认的请求编号，配对令牌由服务端读取。

设置 `LINGNET_PEER_PUBLIC_URL` 为对端可访问的完整 v1 协议地址，便可导出本机配对 JSON。通讯录列表只返回节点元数据。对端凭据保存在数据目录的独立 `node-peers.sqlite`，普通工作区快照只封存会话等工作区数据。

旧版管理 API 的 `GET /api/lingnet/admin/peers` 返回完整通讯录。将导出文件保存在私有位置，再运行 `npm run recovery -- stage-legacy-peers <roster.json> <new-data-dir> <local-node-id>`。命令按通讯录的地址规则校验整批记录，保留原来的配对 ID、名称和备注，并在新目录中写入凭据库。启动隔离实例后可逐个检查连接。

通讯录中的「消息记录」按节点显示收发文本和文件。可直接在配对节点的聊天里输入消息，Enter 发送，Shift+Enter 换行。对端发来的消息开始为未读，打开该节点记录后可标为已读。历史按游标向前翻页，发送待确认记录可用同一消息编号重试。工作区备份包含消息记录、已读状态和收到的文件数据。

聊天中的「测速」沿用两个 v1 协议前缀。获取五次往返时延，并分别测量单路与并行的上传、下载速率。手机先显示延迟，点开可查看速率。

聊天中的「文件」支持选择浏览器文件、拖放、粘贴及按对端文件或目录路径取回。配置 `LINGNET_DOCUMENT_ROOTS` 后可发送范围内的宿主文件或目录，沿用会话文件的私有路径检查。目录以 ZIP 传输。收发原件纳入聊天历史和工作区备份，取回文件在 SHA-256 核验后开放下载。上传未交给对端前可取消，送达待确认可复用原传输编号重试。

使用回环地址 `LINGNET_LEGACY_URL` 和旧版管理令牌 `LINGNET_LEGACY_TOKEN`，运行 `npm run recovery -- stage-legacy-peer-history <local-node-id> <new-data-dir>` 获取节点消息迁移候选。命令保留收发方向、消息编号、已读时间和可取回的文件。源文件缺失、附件已变更和源记录缺少文件校验值的数量会分别报告。复核仍与发送时的大小或校验值不符的文件保留历史记录，原件标为不可取回。旧接口无法完整读取同一时间戳的分组、源记录变化或读取结果不稳定时，本批迁移失败。

运行 `npm run recovery -- verify-legacy-peer-history <data-dir>` 验封，随后可在隔离实例用消息记录检查候选。旧版进行中的记录以送达待确认显示。旧版通讯录和会话数据各有独立的迁移入口。

### 旧节点任务归档

在旧节点任务记录稳定后，使用回环地址 `LINGNET_LEGACY_URL` 和旧版管理令牌 `LINGNET_LEGACY_TOKEN` 生成独立归档候选。

```powershell
npm run recovery -- stage-legacy-peer-tasks <旧节点ID> <新归档目录>
npm run recovery -- verify-legacy-peer-tasks <归档目录>
npm run recovery -- inspect-legacy-peer-tasks <归档目录> [会话ID]
```

支持 `GET /api/lingnet/admin/task-export` 的旧服务会从同一个只读数据库快照流式导出全部会话、轮次及底层线程编号。迁移命令校验编号、顺序和结束计数。尚未提供该接口的旧服务沿用两次对账，目录达 200 条或源记录变化即中止。

旧服务尚未提供完整导出时，可在本机用旧版仓库的当前 CLI 读取同一格式的快照。将输出直接连接迁移命令的标准输入，按上面的命令验封生成的独立候选。

```powershell
uv run --project <legacy-lingnet> python -m lingnet --data-dir <legacy-data> export-peer-tasks |
  node server/recovery-cli.ts stage-legacy-peer-task-stream <legacy-node-id> <new-archive-dir>
```

候选保留原编号、请求上下文、结果和状态，并报告未结束轮次及重复请求编号。本机节点 ID 与候选一致时，可把独立归档目录配置为 `LINGNET_PEER_TASK_ARCHIVE_DIR`，在通讯录「旧节点任务记录」中只读查看。未结束轮次标为待核对。

隔离切换时可显式设置 `LINGNET_PEER_TASK_ARCHIVE_V1=1`，让持有节点令牌的旧客户端通过两个 v1 前缀按原编号读取会话及轮次。该模式声明 `turn_history` 能力。轮次查询保留归档状态，未结束轮次的长等待返回 HTTP 409 提示核对。底层线程编号留在本机归档中。

### 节点任务接待

在独立持久工作区启用节点身份及 `LINGNET_PEER_TASKS=1`，可通过两个 v1 前缀接收新任务。`LINGNET_PEER_TASK_RUNTIMES` 按逗号分隔启用 `codex`、`claude-code` 或 `dsh`，第一个用于省略 `runtime` 的请求，缺省为 `codex`。每轮使用其运行器的模型目录和受限工具权限。同一个节点会话按提交顺序执行，各运行器保留独立原生线程。固定请求编号重发时复用接收回执，队列、续接和结果随工作区持久化。

宿主账号模式额外设置 `LINGNET_HOST_PEER_TASKS=1`。节点客户端通过宿主挂载路径内的 v1 前缀使用节点令牌。宿主界面通过账号核验和分组授权读取接待记录，接待分组默认仅超管可见。

启用 `LINGNET_CODEX_STEERING=1` 或 `LINGNET_CLAUDE_STEERING=1` 的接待运行器可声明 `steer`。追加请求指定 `steer: true` 后，原生运行器确认并入的补充会收到 `context.merged_into`，并与原轮共享最终回执。原轮不可接收或明确拒绝时按所选运行器正常排队。送达不明时按原编号进入待核对，可在接待端对账。

排队任务取消后立即留下回执。运行中收到取消时先记录请求，确认退出后留下结果。取消期间中断的轮次在重启后等待核对，已保存的答复仍可保留。

同时启用 v1 归档读取时，两类会话可从同一地址查询。归档中的固定请求编号会阻止重复派发。

隔离接管可用 `npm run recovery -- stage-legacy-peer-takeover <archive-dir> <session-id|--all> <new-data-dir> --source-stopped`。该选项确认快照取自已停止接待和调度的旧节点，旧节点此后保持停止。命令生成独立原生工作区，保留旧编号和可证明的原生线程。

首次启动前运行 `npm run recovery -- verify-legacy-peer-takeover <staged-data-dir>` 核验候选。启动需使用原节点身份和对应的隔离运行器目录。快照明确未启动且运行设置已知的轮次进入队列，运行过或证据不全的轮次进入待核对。

切换演练前运行 `npm run recovery -- audit-legacy-peer-takeover <archive-dir> <staged-data-dir>`。命令只读核对来源摘要、逐轮回执、会话正文、队列顺序、运行器配置和并入关系。候选含原生检查点时，附上接管时用的 `--codex-evidence` 或 `--claude-evidence` 及对应隔离记录目录。结果输出数量，差异只定位到记录类别与编号。

Codex 在途接管可在 `--source-stopped` 后追加 `--codex-evidence <bindings.json>`，文件为旧轮次编号到原生线程编号的 JSON 映射。`LINGNET_CODEX_HOME` 指向已停止旧运行器的隔离副本，`LINGNET_CODEX_EXECUTABLE` 指定原生程序。通过 `thread/read` 核验最新轮次的来源、时间和原始输入。确认已送达时续回原线程，确认已有最终答复时直接落盘。映射不符时拒绝生成候选。

Claude Code 使用同格式的 `--claude-evidence <bindings.json>`，`LINGNET_CLAUDE_HOME` 指向隔离 CLI 记录目录。命令只读核验该会话最后一条用户输入和时间，通过同一轮的 `end_turn` 确认最终答复。两种映射可以随同一次接管提交。候选运行时继续使用隔离记录和原项目工作目录。

旧主轮已写下终态和回执时，仍停在已并入状态的补充请求可以在候选工作区结算。每条请求保留原编号，读取同一份主轮回执。会话正文只显示一次共享答复。证据不全的轮次进入待核对。

Claude Code 主轮仍在途时，映射只填主轮编号。接管按顺序核验旧版并入记录和 Claude 保存的附加输入。确认后随主轮续跑，并入请求保留原编号并共享结果。旧 CLI 续接时遗漏的附加输入会在首次续接补入上下文。验封结果的 `mergedPending` 记录随主轮一同接管的未结算请求数。

将新版期间新增的节点会话、已结算回执和明确从未投递的任务带回旧版隔离副本。

```powershell
npm run recovery -- backup native <stopped-workspace> <new-backup-dir>
npm run recovery -- export-legacy-peer-rollback <original-archive-dir> <new-backup-dir> <new-bundle.json> --source-stopped
uv run --project <legacy-lingnet> python -m lingnet.peer_task_rollback --data-dir <stopped-legacy-copy> --target-stopped <new-bundle.json>
```

导入逐会话比对切换前的旧版记录，任一前置状态冲突会回滚整批，重复导入返回已应用数量。已有持久化最终答复的轮次直接结算，缺少完成时刻时使用备份记录时间。未发送的轮次保留固定请求编号、模型、权限和投递顺序。已确认送达且有原生线程检查点的 Codex 或 Claude Code 轮次可由旧节点沿原线程续接，并入请求共享该轮回执。Claude Code 的续接提示附带原请求作为核对资料，覆盖原生记录只写入部分内容的情况。旧节点开启接待后才执行队列，运行时沿用隔离 CLI 记录和原项目工作目录。证据不足的轮次须先核对。

## 验收

```powershell
npm run build
npm test
npm run test:browser
```

Playwright 使用 Windows 上的 Chrome，覆盖 1440px 桌面和触摸手机视口，生成工作台、会话工具栏和短视口截图。浏览器验收读取 `dist/`，须在构建完成后运行。测试服务使用独立端口、内存数据库和确定性回复。原生事件测试使用可控 CLI 模拟器，验证工具和子代理更新及页面重载。核心测试覆盖提交回执去重、父子会话、队列顺序、失败屏障、附件与用量持久化和重启待确认状态。

额外的原生 CLI 回归使用 `node tests/native-smoke.ts`。将 `LINGNET_SMOKE_CODEX` 和 `LINGNET_SMOKE_CLAUDE` 指向各自的实际程序；默认创建并回收临时目录，也可用 `LINGNET_SMOKE_DIR` 指定空目录保留证据。测试只连接本机模拟模型，验证真实 CLI 的消息协议，以及 LingNet 的提交去重、重启续接、原生附件交付、用量和失败处理。

将 `LINGNET_SMOKE_DSH` 指向实际程序或包内 `lib/bin.js`，运行 `node --test tests/dsh-acp.test.ts` 可验证 DSH 跨进程续接和旧检查点演练。测试使用临时配置目录和本机模拟模型。

设置 `LINGNET_SMOKE_DSH` 或 `LINGNET_SMOKE_CLAUDE` 后，浏览器套件会运行对应的真实 CLI 审批回归。

## 旧版替换验收门槛

迁移顺序、源码范围和双宿主接入边界见 [替换验收清单](PARITY.md)。

### 宿主身份契约（隔离演练）

在新工作区设置 `LINGNET_HOST_VERIFY_URL=http://127.0.0.1:<port>/<identity>`，必要时用 `LINGNET_HOST_ORIGIN` 指定浏览器的精确宿主源。节点服务仍只绑定回环地址；宿主代理须传递当前登录凭据。核验端点接收 `GET`，仅从凭据返回账号 JSON `{id,name,superuser}`；拒绝返回 `401` 或 `403`，不可用返回 `503`。LingNet 不信任客户端提交的身份头，不在服务不可用时沿用缓存授权。`GET /api/health` 仅供进程探活。

宿主工作区起始无分组；新组归创建者管理。归档保留原分组权限，个人备忘和摘录按账号隔离，离线待发项绑定提交前的账号。宿主工作区不能用匿名预览打开；原预览数据须经迁移，不能直接接管。

隔离部署可设 `LINGNET_MOUNT_PATH=/cluster/lingnet-preview`。宿主只转发这个路径及其子路径，保留完整路径、查询参数、`Origin`、凭据、上传和 SSE；上游 `Host` 改为 LingNet 的回环地址。旧版页面、`/api/lingnet` 和 `/api/device-agent` 不参与转发。每个宿主使用独立的 `LINGNET_DATA_DIR` 与端口。

CodeYun 和 CodeHub 在各自隔离后端设置 `LINGNET_PREVIEW_IDENTITY=1` 后，通过 `/api/lingnet-host/preview-identity` 校验登录。CodeYun 沿用 `cluster.lingnet` 页面授权；CodeHub 使用默认拒绝的 `cluster.lingnet-preview` 授权，旧版超管限制不变。

使用 Bearer 登录的宿主，经同源入口 `POST <挂载路径>/api/host-session`，带当前 `Authorization`。服务签发仅限挂载路径的短期 HttpOnly Cookie；Bearer 不进入 URL、Cookie 或磁盘。刷新、换号及登出或离开预演分别续订或撤销 Cookie。

两个宿主已接入本机 Vite 预演：显式设置 `LINGNET_PREVIEW_TARGET` 为独立 LingNet 回环地址，同时设置各自隔离的 `CODEYUN_DEV_BACKEND_TARGET` 或 `CODEHUB_DEV_BACKEND_TARGET`（CodeHub 还需明确 `CODEHUB_LINGNET_TARGET`，不会回落到旧版默认端口）。给宿主 Vite 选不同于现用服务的回环端口；`LINGNET_HOST_ORIGIN` 使用该 Vite 源，`LINGNET_MOUNT_PATH` 为 `/cluster/lingnet-preview`。登录宿主后访问 `/cluster/lingnet-preview`；使用独立数据及测试账号，不启动或切换生产。该入口不进入正式构建。

回归时将 `LINGNET_SMOKE_CODEYUN` 和 `LINGNET_SMOKE_CODEHUB` 设为两套仓库根目录，再运行 `npm run test:browser -- tests/host-vite.spec.ts`。测试加载两套实际 Vite 配置并使用隔离账号，不连接运行中的宿主。

端到端账号回归用同样的仓库路径运行 `npm run test:browser -- tests/host-login.spec.ts`。需有宿主各自的 Python 环境和前端依赖。测试从实际登录页面进入预演，临时账号通过宿主公开接口注册、授权与撤权。CodeYun 启用鉴权、授权和预演路由，CodeHub 启动应用入口并关闭后台作业。

要在同一测试中演练原生接管及数据回切，额外设置 `LINGNET_TEST_LEGACY_ROOT`、`LINGNET_TEST_LEGACY_PYTHON` 和 `LINGNET_SMOKE_CODEX`。测试停止隔离旧进程后启动封存的原生工作区，使用真实 Codex 和回环模型，停写后把完成历史与暂停队列导回旧版。两次导入后从重新启动的旧服务对账；不停止或连接生产宿主。

正式地址的隔离演练沿用上述回环目标，在宿主 Vite 启动前设 `LINGNET_PREVIEW_CANONICAL=1`，让 `/cluster/lingnet` 加载 LingNet。移除该变量并重启隔离前端即可回到旧版，独立预演地址仍可复核 LingNet 写入。两套旧版节点 API 继续走各自旧服务。这个开关只在 Vite 开发服务生效。

为端到端账号回归另设 `LINGNET_TEST_LEGACY_ROOT` 和 `LINGNET_TEST_LEGACY_PYTHON`，可验证正式地址切换回滚、旧版 ACL 与暂停发件箱迁移、旧投递编号防重及写入副本回退。演练使用隔离的旧版进程、宿主账号库和 LingNet 数据目录。

构建产物演练使用相同的四个环境变量，运行 `node scripts/verify-host-release.ts`。脚本在临时目录构建两套宿主的默认和 `lingnet-release` 产物，隔离验证 `/cluster/lingnet` 在两份产物间切换。CodeHub 的构建产物由 Windows 独立入口的静态服务和代理加载，并复核旧版管理接口的超管权限。发布候选把该地址接到同源的 `/cluster/lingnet-preview/`，宿主需将该路径及子路径转给独立 LingNet 进程，并继续使用原账号核验。默认构建和 `LINGNET_PREVIEW_CANONICAL` 沿用各自的原行为。

CodeYun 在 yun 的 Nginx 通过独立的回环访客端口转发到 mf 上的 LingNet。对站点配置副本运行 `uv run python -m scripts.deploy.lingnet_ingress <site-copy> --port <visitor-port>` 生成候选，省略 `--port` 从候选生成撤回版本。该命令只输出配置文本。部署隧道时，访客监听和 LingNet 服务端均绑定 `127.0.0.1`。

CodeYun 的 `scripts/deploy/lingnet-tunnel/mf.toml` 和 `yun.toml` 是配对的 FRP STCP 配置。两端使用相同的 `FRP_SERVER_PORT`、`FRP_AUTH_TOKEN` 和 `CODEYUN_LINGNET_STCP_KEY`。mf 另填写 `FRP_SERVER_ADDR` 和 `CODEYUN_LINGNET_LOCAL_PORT`，yun 填写 `CODEYUN_LINGNET_VISITOR_PORT`，后者也用于 Nginx 候选。分别在两端用 `frpc verify -c <config>` 校验配置。CodeYun 的 `backend/tests/test_lingnet_ingress.py` 可通过 `CODEYUN_TEST_NGINX` 和 `CODEYUN_TEST_FRP_BIN` 启用本机隔离回归。

CodeHub 的 Windows `scripts/serve.py` 和 Mac 静态网关均通过 `CODEHUB_PUBLIC_LINGNET=http://127.0.0.1:<port>` 显式挂载该路径。Windows 可用 `--dist <path>` 指定隔离构建产物。两套宿主分别将 `LINGNET_HOST_ORIGIN` 设为浏览器访问的宿主 Origin，`LINGNET_MOUNT_PATH` 设为 `/cluster/lingnet-preview`。

CodeHub 正式接管时，在宿主后端开启 `LINGNET_PRODUCTION_IDENTITY=1`，并让候选权限映射及 `LINGNET_HOST_VERIFY_URL` 使用宿主的回环 `/api/lingnet-host/production-identity`。该入口沿用旧版 `cluster.lingnet` 和超管要求。隔离预演继续使用 `LINGNET_PREVIEW_IDENTITY=1` 与 `/api/lingnet-host/preview-identity`。

- 会话：旧分组与权限、模型和供应商设置、原生线程迁移、工具审批、运行中引导、终端联动。
- 设备：节点配对、旧版节点协议、跨设备会话与文件传输、MCP 入口。
- 宿主：CodeYun / CodeHub 账号授权与路由，技能、记忆、评论收藏页面，独立进程托管与回滚。
- 数据：旧版历史、附件、队列与权限迁移；在隔离实例复核数据并验证回滚。旧版只读对照和 LingNet 自身的备份不算迁移验收。

会话运行时使用一条工作台事件流，后台会话同步到有容量上限的本地内存缓存。断开后从服务端快照恢复。旧版只读对照通过公开运行事件显示 Codex 和 Claude Code 的子代理和输出，浏览器定时刷新快照。

正式替换仍需验收真实账户与模型权限、交互审批与子代理控制、更多二进制格式、设备互联与文件传输、生产数据迁移回滚，以及 CodeYun/CodeHub 的宿主嵌入。Node 24 的 SQLite 模块在运行时标记为实验性。

## License

Apache License 2.0. See [LICENSE](LICENSE).
