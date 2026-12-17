# dsh-superagent 迁移到 DSH 0.3.0-rc.3

## 使用范围

宿主和 DSH peer 依赖声明 `^0.3.0-rc.3`，不再支持 0.2.x。开发依赖和加载验证固定在 `0.3.0-rc.3`。范围允许的后续版本仍需重新验收，尤其要复查工具注册、事件顺序和 Web 认证。Node.js 要满足 `^24.22.3 || >=26.13.1`。托管凭据还需 Linux、`/usr/bin/bwrap` 和用户命名空间。

Web profile 加载 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`dsh-superagent`。在 profile 的 `cordis.patch.yml` 给 `dsh-superagent` 指定独立的绝对路径 `stateDir`，见[示例](../examples/profile.cordis.patch.yml)。新增、删除仓库和调节限制可在线生效。移除仓库会停止该仓库的工作。更换 `stateDir` 仍会重新挂载。已运行过未隔离 Shell 的部署在第一次保存凭据前，仍须停止旧作业并重启服务。

仅在需要登录时执行 `scripts/dsh-superagent url`。该链接含令牌，请勿写入监控日志。原先从 `start` 或 `status` 提取登录链接的脚本需要改用此命令。`check` 对无法认证的在线服务报告错误并返回 2，保留运行进程。网络不可达时仍按原策略恢复，手动停止标记仍有效。

## 核对依据

对照了 [两个标签的源码](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.2.1-alpha.2...dsh-v0.3.0-rc.3)（`d74326738864` 到 `181d6850adc0`）、[目标发布页](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3)和 npm 发布内容。旧依赖按原锁文件在独立目录还原，另解包两个 bundle 和相关工具。目标端用官方 CLI 安装并核对各包 `package.json`、`exports`、`lib/types/**/*.d.ts`、运行代码和预设。实际安装树中含 CLI 的 379 个 DSH 包均为 rc.3，冒烟脚本逐项检查本插件的 30 个 DSH peer 以及 Cordis、loader 和 Schemastery 的实际安装版本。

旧版 Web `standard` 发布包与标签有一行计划模式的提示语差异，工具配置相同。目标发布包的 [standard.patch.yml][standard] 与标签逐字节相同。还对照了官方 [chat 预设][chat] 的工具白名单、[Web 服务配置][web]和[插件管理器][plugin]的插槽用法。下表的旧版指 0.2.1-alpha.2。

## 破坏性变更及默认行为变化

| 耦合面 | 迁移时需要处理的差异 |
| --- | --- |
| 包与入口 | Node 范围从 `^22.19.0 \|\| >=24.0.0` 收紧。Cordis 从 4.0.5-alpha.1 升到 4.2.1，loader 从 1.0.6-alpha.1 升到 1.2.1，Schemastery 从 3.18.5-alpha.1 升到 3.20.1。Web 使用 React 19.3.1。服务端显式注入 sessions、sessionQuery、sessionProjections 和 modelController，前端声明 sessions 与 slots 所属插件。 |
| Session 日志与历史 | 旧 `sessionController.inspect()` 已移除。使用 [sessionQuery][query] 的可释放观察对象，按 `header` 和日志偏移读取。Session 原始事件改用异步 `readEvents`，持久化句柄按页读，种子继承边界为 `inheritedEventCount`。 |
| 模型与调用 | `ModelCatalog` 转到 `dsh-api-settings-controller/types`，从 [modelController.catalog()][catalog] 查询。选择由 [AgentModel 和投影][model] 管理。[Agent 循环][agent] 在 pre-step 之前已确定本步请求的模型。 |
| 工具与预设 | [文件工具][fs] 可注册 `apply_patch`。[子代理控制][control] 合并 `list_agents`，并提供 `wait_agent`。新版 standard 关闭 `interrupt_agent`，使用 `modelSelection` 和 `modelDiscovery`，增加自定义技能目录和 Cordis、文档等工具入口。仅复制预设会改变原有权限。远程 `ToolExecution.host` 会绕开本地进程包装。 |
| 子代理与后台作业 | [新生命周期][tree] 区分正在创建、已发布、外部和已卸载的子代理。`agent/created` 早于子代理所有权发布。维护阶段公开状态仍是 idle。根会话的树级 join 和单个 Agent 的 `whenIdle()` 覆盖范围不同。 |
| 前端 | [ConfigFormSnapshot][form] 移除了 `mode`，读写依据 `status`、`writable` 和 `revision`。会话 `byId` 还含暂留的子代理摘要，导航必须检查 [list.ids][sessions]。 |
| Web 健康检查 | 真实 Web profile 未认证访问管理 API 返回 401。普通浏览器登录会建立持久登录记录。[被动连接][auth] 需要临时 Cookie 和仍在连接的 WebSocket。管理 API 仍验证来源、端口和 `x-orchestrator-request`。 |

## 候选替换与实测结论

| 原能力及不变量 | 结论 | 源码、实测与实现位置 |
| --- | --- | --- |
| 角色工具列表和实际派发必须一致 | **替换** | 官方 [NativeToolRegistry][native] 的 `allow` 同时限制继承、本地和延迟注册的工具。删除手写展示和执行器过滤，在 `src/app/native-tools.ts` 统一挂载。主会话、审查器不允许写文件和子代理。执行器保留 `interrupt_agent`，子孙代理沿用 standard 并排除该工具。所有角色均拒绝 `apply_patch` 和 `wait_agent`。只按名称过滤时，真实宿主能在记忆关闭后注册同名工具并进入清单。增加 [tools.restrict][restrict] 的 deny 列表，保留本地工具并屏蔽继承的同名工具。应用诊断仅开放六个本地工具，用 `restrict({ allow: [] })` 拒绝全部继承工具。 |
| 前台命令及 job 等待上限 | **原生配置，保留业务守卫** | 旧版已支持 [Shell 转后台][bash] 和 [job_output][jobs]。三种角色在 `cordis.patch.yml` 显式开启转后台并把 Shell 和等待上限设为 5 秒。真实 Bash 执行 40 秒命令，请求 30 秒仍约 5 秒转后台。请求等待 25 秒也约 5 秒返回 running。没有 job 控制器或宿主拒绝接纳时原生工具会超时终止。standard 子代理沿用 60 秒。主会话继续拒绝主动 sleep 和长等待。 |
| 预设固定、展示与已存会话 | **薄封装** | [agentPresets][preset] 的 `list()` 实际返回三个内部预设，没有隐藏字段，保留名称、用途提示和顺序 90、91、92。空白会话切到 standard 后，选择事件及组合预设均恢复为对应角色，首回合后宿主锁定选择。已有 standard 主会话保留更严格的等待检查。 |
| 角色模型只初始化一次，用户选择优先 | **替换** | `src/app/role-models.ts` 读取 `modelSelection.next/lastUsed`，使用 `agent.model.select` 后定向 flush。控制器的用户选模还会修改全局默认。真实 Agent 循环与本地 LLM 适配器验证首步、后续步骤、并发手动切换和持久化失败重试，见 `tests/role-models.spec.ts`。 |
| 无唤醒的历史快照、证据和投递 | **替换读取接口，保留去重** | `src/app/session-history.ts` 用 `using` 释放观察，限定上界 `cursor + 1`。实测游标 5 时追加事件，无上界能读到 7 条，限定后为 6 条。冷会话不创建 Agent。`src/app/delivery.ts` 用 `sessions.flush(session)` 确认写入，保留生产者消息 ID、收件箱和旧记录归属识别。[用户 RPC 收据][rpc] 不能替代插件通知。 |
| 多仓库共享同一宿主进程 | **保留隔离，删除全局回退** | [shellEnv][env] 能接收业务变量，实测拒绝 PATH 和 GIT_CONFIG_GLOBAL。保留 `src/infra/scoped-environment.ts` 的 AsyncLocalStorage 及每次调用的 spawn、resolveExecutable 和终端保护，移除切换进程环境的路径。并发命令分别读到各自的仓库、工单和 Git 配置。 |
| 托管凭据和本机隔离 | **保留** | [通用 bwrap 参数][bwrap] 的 workspace-write 只读映射宿主根，不能提供本项目所需的私有网络、环境清除和受限代理。`src/infra/worker-sandbox.ts` 继续使用白名单挂载、私有 HOME、网络隔离和仓库代理。拒绝原生直接读写、交互终端和远程工具绕行。实测 Shell 不能看到宿主哨兵文件、凭据目录及测试令牌，能够访问专属代理套接字。移除仓库后，DSH 仍保留三个 Agent，撤销工具注册表无法拦住独立的 [Web 终端][terminal]。按 Agent 实例记录受管状态，复测均拒绝终端和未隔离的启动请求。 |
| 可复用的执行器、整树停止、不误唤醒 | **薄封装** | [drainDescendants][tree] 永久关闭根的接纳，实测后续启动返回 DRAINING。单次中断可能留下被孙代理唤醒的子代理。`src/executor/background.ts` 使用 `rootOf`、根作用域 start/end、`interrupt`、`waitForTreeWork` 和 `runMaintenance`。调用者接收结果的外部任务没有目录记录，必须从事件追踪。冷孙代理按持久化父链确认归属。先注册 job 等待，再发出 kill 并收集结束事件，实测 settled.awaited 为 true。完整关闭时若先等其他工作会多出两个回合，调整顺序后为零。 |
| 在线变更和重新挂载 | **薄封装** | `src/index.ts` 和 `src/deployment.ts` 使用 Schemastery volatile 值、Cordis loader 通知、隔离 Fiber 和原生 settings，保留串行增删、共享配额和清理逻辑。真实 profile 从两个仓库变到三个再回到两个，原 Agent 和运行中的 job 均保留。 |
| 无工具单次内存分析和计量 | **保留业务边界** | [LLM 流][llm] 与 BlockAssembler 直接完成分析，拒绝工具块和超限输出。分析输入按字段脱敏后再序列化，防止末尾的凭据连同 JSON 引号一起被替换。采集与整理各一次调用、零工具、零新 Agent。远程执行不能生成本机证明。[内置计量投影][usage] 的尝试、压缩摘要和提供商分组口径与工单不同，`src/app/usage.ts` 继续读取去掉继承部分的助手消息及压缩摘要。 |
| 管理界面与命令行 | **薄封装** | 官方 sidebar、main、plugins.row.config 插槽和 locale 继续使用。保留一次刷新、取消过期导航和本地化错误。命令行只向相同回环来源交换启动令牌，不跟随跳转、不用代理、不把 Cookie 写盘。实测 401、302、升级 101、带 Cookie 的请求 200，断开后同一 Cookie 返回 401。 |

## 复现与边界

在仓库根目录，使用匹配的 Node.js、pnpm 11.7.0、npm、Python 3、Git 及 Linux 常用命令运行以下检查。

```sh
pnpm install --frozen-lockfile
pnpm peers check
pnpm check
sh scripts/rc3-smoke/run.sh
CHECK_MANAGED=1 sh scripts/rc3-smoke/run.sh
```

冒烟脚本在临时目录安装 `npm pack` 产物和 `@deepseek-ai/dsh@0.3.0-rc.3`，使用空白 HOME、临时 profile、回环端口和合成账号。首次安装需要 npm 包源。探针用真实的会话、工具、作业、子代理和 Web 服务，在模型调用前暂停测试回合。另将 `scripts/memory-smoke` 按宿主插件加载，用相同安装树和独立数据库检查冷历史、证据、并发检索、执行证明和发布安全。探针注册仅在内存中返回固定响应的本地 LLM 适配器，用合成输入跑通采集、重复投递和整理。脚本验证两次分析请求的先后顺序、工具清单、脱敏和 Agent 数量。独立的 `DSH_MEMORY_SMOKE_HOST_ONLY=1` 模式会跳过采集和整理，以上两个命令均不使用此模式。

浏览器验收另在实际 Web profile 的 Chromium 中进行。分别使用中文和英文查看侧栏、打开主会话、新增第三个仓库，并从插件配置页把提示词上限从 100000 改为 101000，核实成功提示和保存结果。认证后调用 state、models、repositories 均为 200，缺少管理请求头时为 403。命令行冒烟不代替浏览器验收。

另在临时 profile 用独立的服务日志测试认证失败。启动链接缺失、令牌失效时，`check` 均返回 2。恢复原链接后，`check` 静默返回 0，`start` 和 `status` 隐去令牌，`url` 返回原链接。整个过程中服务 PID 未变。

验证环境为 Linux 和 Node.js 24.22.3。没有发送真实平台消息或使用生产凭据，未向外部模型提供商发请求。未运行 Windows PowerShell、macOS 或后续 DSH 版本。

[standard]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/bundle/web-app/presets/standard.patch.yml
[chat]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/bundle/web-app/presets/chat.patch.yml
[web]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/bundle/web-app/cordis.patch.yml
[plugin]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/client/ui-plugin-manager/src/client/index.ts
[query]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/session-query/session-query/src/index.ts
[catalog]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/api/settings-controller/src/index.ts
[model]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/core/agent/src/model-selection.ts
[agent]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/core/agent-loop/src/agent.ts
[fs]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/fs/tool-fs/src/index.ts
[control]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/subagent/tool-subagent-control/src/index.ts
[tree]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/subagent/subagent/src/manager.ts
[form]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/client/ui-settings/src/client/config-form-types.ts
[sessions]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/api/session-controller/src/client/contract/sessions.ts
[auth]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/host/authentication-token/src/browser-auth.ts
[restrict]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/core/tools/src/index.ts
[native]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/core/tool-registry-native/src/index.ts
[bash]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/shell/tool-bash/src/index.ts
[jobs]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/jobs/tool-jobs/src/index.ts
[preset]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/preset/agent-preset-registry/src/index.ts
[rpc]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/api/session-controller/src/commands.ts
[env]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/shell/shell-env/src/index.ts
[bwrap]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/util/bwrap/src/index.ts
[llm]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/llm/llm/src/index.ts
[usage]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/llm/token-meter/src/usage-projection.ts
[terminal]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/api/terminal-controller/src/index.ts
