# dsh-graceful-restart

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)(DSH) 提供的**优雅重启**插件：更新/启停插件后，不需要手动关掉桌面应用重开；服务会先保存会话、等其他并行会话跑完当前回合，再自动退出，并由桌面壳守护进程拉起新进程、自动刷新页面。

[English](./README.en.md)

## 解决什么问题

DSH Web 是单进程多会话架构。更新插件(尤其 `dsh plugin add/update` 重写 profile 的 node_modules)时，框架级依赖变更**按设计需要整个进程重启**。这会导致：

- 正在服务的 Web 页面突然断线，必须手动重开桌面应用；
- 其他并行会话的在途回合被一并打断；
- 重开后落到新会话，需要手动找回旧会话继续工作。

本插件把「重启」从手动、破坏性的操作，变成**自动、排水式、可授权的流程**。

## 特性

- **`/restart` 命令**：默认先等待所有会话完成当前回合(排水 drain)，再优雅退出；`/restart now` 立即重启。
- **`gracefulRestart` RPC**：`restart` / `status` / `getSettings` / `setSettings`，可被任意客户端/宿主插件调用。
- **自动重启授权**：一次授权(持久化到 `$DSH_HOME/graceful-restart.json`)，之后安装/卸载/启停插件时自动排队重启，全程零点击；即使设置页已关闭也照样生效(宿主侧直连服务)。
- **排水保护**：重启前轮询 `ctx.agents`，直到没有 `running` 的会话；等待用户审批/回答的会话视为空闲，不会被拖住。默认最多等 10 分钟，超时兜底重启。
- **重启续跑**：真的被打断的回合（`/restart now`、排水超时）会在退出前记下会话；重启回来后，这些会话一恢复就自动收到一条「从中断处继续」的消息，不用你再敲一遍。排水成功的重启不记录——它没打断任何东西。
- **配套桌面守护**：DSH 桌面壳(`desktop/main.js`)死亡自动拉起 + 3 秒心跳 + 页面自动刷新 + 崩溃循环保护(见 [docs/desktop-watchdog.md](./docs/desktop-watchdog.md))。

## 安装

```bash
# 1. 从 GitHub 安装到当前 web profile
dsh plugin --profile web add github:hskelp9527-pixel/dsh-graceful-restart

# 2. 把插件加载进 cordis.patch.yml（如果安装器没有自动写入）
#    在 ~/.dsh/profiles/web/cordis.patch.yml 里追加：
#
#     - insert:
#         - id: graceful-restart
#           name: 'dsh-graceful-restart'

# 3. 重启一次 dsh web 让插件生效
```

> 建议同时启用桌面壳守护（`desktop/main.js` 的看门狗补丁），否则进程退出后仍需手动重开桌面应用。补丁内容见 [docs/desktop-watchdog.md](./docs/desktop-watchdog.md)。

## 使用

### 命令

| 命令 | 行为 |
| --- | --- |
| `/restart` | 排队：等其他会话完成当前回合后优雅重启（默认最多等 10 分钟） |
| `/restart now` | 立即优雅重启（仍会保存会话、拆除插件树） |

### 自动重启授权

在「设置 → 插件 → 插件市场」标签页打开「**更新/启停插件后自动重启**」开关：

- 开启后，插件市场的安装/卸载操作完成时自动排队排水重启，无需点击；
- 授权持久化在 `~/.dsh/graceful-restart.json`；
- 悬停开关可查看完整说明。

### RPC

| 方法 | 参数 | 说明 |
| --- | --- | --- |
| `gracefulRestart/restart` | `{ drain?, drainTimeoutMs?, delayMs? }` | 排队/立即重启 |
| `gracefulRestart/status` | - | 当前是否有待处理的重启、进行中会话数、剩余预算 |
| `gracefulRestart/getSettings` | - | 读取授权与排水预算 |
| `gracefulRestart/setSettings` | `{ autoRestart, drainTimeoutMs }` | 写入授权与排水预算 |

RPC 走 DSH 标准通道：`POST /api/gracefulRestart/<method>`，`args` 对象字段按参数名映射到方法形参。

## 工作原理

1. 触发来源：`/restart` 命令、客户端 RPC、或宿主插件(如 plugin-market)调用 `autoRestartIfAuthorized()`。
2. **排水**：`ctx.agents.list()` 中仍有 `status === "running"` 的 Agent 时，每秒轮询等待；回合结束即会话落盘，因此退出点永远不会切断在途步骤。
3. **优雅退出**：调用启动器提供的 `ctx.appExit(code)`（有界关停：冲刷会话、拆除插件树、回收 MCP 子进程），随后进程退出。
4. **守护拉起**：桌面壳看门狗探测到服务死亡后自动重启并刷新页面；会话完整保留在 `~/.dsh/sessions/<workspace>/<id>/session.jsonl.zstd`，侧边栏可随时找回。
5. **续跑**：退出前把当时仍在 `running` 的会话 id 写进 `graceful-restart.json`；新进程启动时读出并**先清空文件**（一次重启只续一次，中途崩了也不会重放），然后监听 `agent/created`，会话一回到在线状态就 `agent.followup()` 投一条续跑消息。防死循环三道闸：一次性消费、15 分钟新鲜期、同一会话最多连续续跑 3 次。

## 开发

```bash
# 语法校验
node --check lib/index.js

# 续跑逻辑自检（标记、一次性消费、链路上限、过期丢弃）
node scripts/continuation-test.mjs

# 本地直连插件（无需客户端）
# 直接修改源码后重启 dsh web 生效
```

插件为纯宿主端实现，无构建步骤。目录结构：

```
dsh-graceful-restart/
├── package.json
├── lib/
│   └── index.js        # 宿主端：命令 + RPC + 排水 + 授权存储 + 重启续跑
├── scripts/
│   └── continuation-test.mjs # 续跑逻辑自检
├── docs/
│   └── desktop-watchdog.md   # 桌面壳守护补丁说明
├── README.md / README.en.md
├── CHANGELOG.md
├── LICENSE
└── CONTRIBUTING.md / SECURITY.md
```

## License

[MIT](./LICENSE)
