# Orca 前端交付工作流

在 Orca 中把需求资料和当前 Git 工作区关联起来：先依据源码澄清，再按需推进 Spec、设计、接口、开发、QA、测试部署和签收。插件不要求业务仓库采用特定框架，也不要求业务仓库安装本插件的 npm 依赖。

## 安装和更新

需要 Orca 1.4.300+、本机 Git、能在 Orca 终端运行的 Node.js 22+，以及可执行任务的本机 Orca Bot。当前支持 macOS/Linux 本机 Git 仓库与 worktree，不支持远程工作区或普通非 Git 目录。

```sh
orca plugin install keleen/orca-front-dev-flow@v0.3.0 --json
```

安装代码插件时，Orca 会先返回 `approval_required` 和重试命令。核对发布者、版本、源码和权限，再用返回的 `--approve` 指纹执行重试，不要复用其他版本的指纹。插件是 `trusted-worker`，以当前用户运行 Node，用于读取 Git 和需求资料、写本地产物、创建派单终端、保存 Bot 绑定并发审核通知。只在你信任的环境启用。

```sh
orca plugin open keleen.frontend-workflow --panel frontend-workflow --json
orca plugin update keleen.frontend-workflow --json
orca plugin uninstall keleen.frontend-workflow --json
```

`@v0.3.0` 是上一版发布。使用包含下述能力的版本时，把 ref 换成对应提交 SHA 或已发布版本。想跟随最新版本可用不带 `@ref` 的安装指令；更新时按 Orca 输出核对版本及授权。卸载不删除工作区需求产物或本机 Bot。旧单体插件的绑定和记录不自动迁移；两者不应同时调度同一工作区的同一需求。

## 安装后创建并绑定 Bot

**安装插件不会自动创建 Bot。** 在 Orca 的 **Bots** 页面创建独立的本机 Codex Bot，或者复用已具备职责和工具权限的本机 Bot。填写表中的建议显示名称，将对应 `SOUL.md` 内容用作角色说明。再打开插件的 **Bot 绑定**，逐角色选择已创建的 Bot 并保存。派单按 ID，不要求显示名称完全一致；不要为同一工作流的不同执行角色复用同一个 Bot ID。

| 建议显示名称 | 角色模板 | 何时需要 |
| --- | --- | --- |
| 需求与 Spec Bot | [requirement/SOUL.md](bots/requirement/SOUL.md) | 所有需求；仅澄清只创建这一位 |
| 设计与视觉 Bot | [design/SOUL.md](bots/design/SOUL.md) | 涉及设计、UI 实现与视觉验收 |
| 前端开发 Bot | [development/SOUL.md](bots/development/SOUL.md) | 接口契约、代码实现、集成检查 |
| QA 与 E2E Bot | [qa/SOUL.md](bots/qa/SOUL.md) | 用例、测试脚本、真实联调与回归 |
| 埋点验收 Bot | [analytics/SOUL.md](bots/analytics/SOUL.md) | 埋点口径与单路入库验收 |
| 双路埋点对账 Bot | [analytics-parity/SOUL.md](bots/analytics-parity/SOUL.md) | 配置两个测试数据源时，执行双路实际对账；口径仍由埋点验收 Bot 负责 |
| 前端需求协调 Bot | [coordinator/SOUL.md](bots/coordinator/SOUL.md) | 仅开发版的可选链接采集入口，不在面板绑定中 |

按需授予 Bot 仓库、设计、浏览器和测试数据的最小访问范围。Bot 暂停、权限不足或缺少绑定时，相关阶段等待处理。

### 按阶段准备 Skill 和工具

面板的阶段详情显示所需 Skill、版本、实际工具和阻塞原因。随包 Skill 使用插件锁定的副本。仅澄清 Markdown 或工作区文件时，只需需求 Bot 和本机 Git。涉及外链、浏览器、Figma 或数据源时，在阶段详情点击 **验证 Bot 能力**。它向绑定的 Bot 发出只读能力检查。通过后可继续原业务派单，能力回执与业务验收各自归档。

从对应插件源码目录使用安装助手。用 `plan` 预览来源与摘要，`install` 安装，`verify` 重新核对整包。条件键与 [角色清单](bots/design/skills.json) 一致。

```sh
node scripts/setup-skills.mjs plan --role design --stage ui-build --context '{"designSource":"figma"}'
node scripts/setup-skills.mjs install token-map --approve '<整包 SHA-256>'
node scripts/setup-skills.mjs verify token-map
```

公共包在 [Skill 版本锁](skills/skills.lock.json) 中固定 Git 提交、子目录及 SHA-256。安装前由维护者核对实际来源及许可证，`--approve` 只确认这个整包摘要。团队包由维护方提供获准分发的完整目录，导入时提供版本、维护者与分发许可证。先检查相对引用、脚本和敏感配置，使用 `inspect` 计算该候选包的摘要。

```sh
node scripts/setup-skills.mjs inspect sensor-cli --source /absolute/path/to/approved/sensor-cli
node scripts/setup-skills.mjs install sensor-cli --source /absolute/path/to/approved/sensor-cli \
  --version '<版本>' --digest '<已审核 SHA-256>' --maintainer '<维护方>' --license '<分发许可>'
```

`validating-analytics-end-to-end-parity` 与其依赖的 `sensor-cli`、`snowplow-db` 一起启用。简报列出同一快照中每包的实际路径，团队文档里的本机示例路径据此替换。原始数据与登录凭据留在既有私有目录或执行环境。Orca 工具配置可用 `orca bot tools --bot <Bot> --environment local --json` 核对 Bot 自带或继承的 MCP。相同系统账号可以共享工具和文件权限，需要隔离的项目应使用独立运行身份与服务端授权。

默认将受管理版本放在 `~/.orca-front-dev-flow/skill-packages/`。同一摘要可重复安装。若需要 Codex 自动发现，在 `install` 增加 `--native project` 或 `--native user`，分别写入当前项目或执行用户的 `.agents/skills`。同名异版会保留现有目录并报冲突，在 Bot 的新会话中核对实际发现结果。普通 Orca 派单按简报路径加载，无需复制到原生目录。

新建需求保存当时的清单。运行记录保存 Bot ID、Skill 摘要、目标、资料修订与部署 SHA。面板 **应用当前 Skill 与项目配置** 会重验受影响阶段，历史记录按原协议读取。团队包用 `node scripts/setup-skills.mjs activate <Skill ID> --digest <旧版本摘要>` 切换当前版本。公共包随插件锁更新，需要回滚时安装之前对应的插件 ref，再在需求中应用该版配置。Orca 卸载保留本机受管理版本、用户 Skill 和业务证据，供历史运行复查。

## 五分钟：在任意 Git 仓库澄清需求

1. 把 Git 仓库添加到 Orca，打开目标仓库或 worktree。确认面板显示正确的工作区和分支。
2. 绑定「需求与 Spec Bot」，点击 **新建需求**。填写编号、标题和 Markdown 描述，或选择工作区内 Markdown 相对路径、外部 PRD 链接。PRD 版本可选；外链需要 Bot 有实际读取权限。
3. 点击 **创建需求目录 → 运行就绪任务**。Bot 读取当前仓库已有规则、源码和测试，对照需求列出现状、待决策问题、影响与验收条件。默认只调度澄清，不修改业务源码，不提交、不推送。建议首次用脱敏内容演练。
4. 点开「需求澄清」节点看报告和证据，填写确认人及确认结论。待决事项先处理，再编辑资料并重验。配置信息缺失时只记缺口，不把推测写成已确认规则。

默认目标 `web`，归档在 `docs/requirements/<需求编号>/`。同一归档中的相同编号不会重复建单。

## 接入完整交付

在业务仓库增加 `.orca/frontend-workflow.json` 后新建需求。当前需求保存创建时的模式和目标；配置变更不会自动扩大已有需求范围。旧版记录及仅澄清记录不自动转为交付；升级时用新编号并引用已确认报告。

- [单应用配置](examples/single-app.json) 和 [多目标配置](examples/multi-target.json) 可复制到上述路径。设置 `mode: "delivery"`，按需调整 `archive`、`targets` 和 `verification`。
- `targets[].id` 是结果协议和 CI 版本查询使用的稳定 ID；多目标可选全部或单一目标。`paths` 是在 Spec 中可提议的仓库相对文件/目录，不是写入授权。可给多个目标配置共享路径，重叠的写入任务串行执行。
- `dependencies` 可选。用 `designSource` 选 `figma`、`export` 或仓库自有设计入口 `project`。未登记时，Figma 链接采用在线路线。可用 `figmaMcp` 和 `prdMcp` 指定 Bot 可见的服务器名。用 `browser: "playwright"` 启用受审团队包，`storybook: true` 启用 Storybook 相关 Skill。双路 QA 可用 `capture: "cdp"` 选择受审的 macOS CDP 采集包。自定义节点只可选择插件清单中已登记的 Skill ID。
- `verification` 用于描述项目已有命令、测试入口或手工验收规则；插件不把此文本当作命令执行。归档和目标路径不得越界、经过符号链接或相互重叠。建议把需求归档和 `test-results/` 加到业务仓库本机 `.git/info/exclude`，或按团队约定写入 `.gitignore`，避免未经审查入 Git。
- 建档时明确 UI、API、埋点是否适用，登记对应版本和资料。已明确不适用才跳过；待确认或缺证据时停在对应节点。
- 澄清和基线确认后审阅 Spec、用例和文件分工，在面板通过 **实施方案联合审核**。插件才会推进已批准的实现、测试脚本和集成；集成只创建本地测试提交，不推送。
- 配好测试 CI 后，插件先核对部署运行版本，再推进真实联调、E2E、视觉、回归和适用的埋点检查。人审签收后生成交付摘要。输入、实现或运行版本变化会令受影响的证据失效。

### 本机项目、CI 和埋点

在 `~/.orca-front-dev-flow/projects.json` 登记需要外部接单、部署或校验埋点的仓库。零配置澄清不需要该文件。目录权限 `0700`、文件权限 `0600`。参考 [本机项目示例](examples/projects.example.json)，把 `repoId` 换成 `orca repo list --environment local --json` 中本机仓库的 ID。

- `sources` 填允许的需求来源 origin；不用外链采集时填 `[]`。定义外链路由时，`baseBranch` 必须是 Orca 可检出的完整 Git ref；可选 `scope` 限定目标。
- `testUrl` 和 `ci.versions` 只能登记获准的 HTTPS 测试环境。每个选中目标需要独立配置版本查询 URL，响应为 `{"commit":"<40 位部署 Git SHA>"}`。响应不能缓存旧版本，也不能重定向。缺配置则部署节点阻塞，Mock 不会让真实验收通过。
- `analyticsProject` 指定 Bot 获准读取的主测试数据源；添加不同的 `analyticsSecondaryProject` 即启用双路对账。配置名称不等于授予工具权限；在 Orca Bot 的工具配置单独连接并限制到测试数据。凭据留在本机安全配置或执行环境，不写入需求、工作区或示例。
- `analyticsEvidence` 登记 `adapter`（`project`、`sensors`、`guanlu`、`sensors-guanlu`）、`key`、`slaSeconds` 以及主、次源的真实 `dataset`、`timeField`、`timeUnit`、`timezone` 和精确的 `filter`。需要在口径阶段读字段元数据时设置 `metadata: true`。双路需要 `secondary`。通用 `project` 复用仓库登记的只读适配器，数据源可用 `readonlyEntry` 指向仓库内已批准的入口，可按口径允许浏览器重试。Z/V 的 `sensors-guanlu` 固定使用 `sensors_event_id` 严格配对。
- 项目缺少 CI 并不影响澄清。补齐部署配置后，在手动需求中点 **编辑资料 → 保存资料** 重新读取本机配置，再推进工作流。外部接单则用原需求编号重新采集。

CI 适配器只从本机配置选择。它收到 `ensure-test-deployment <Base64URL JSON>`，解码为 `environment`、`commit`、`directory`、`requirement`、`targets` 和 `idempotencyKey`。标准输出只写 JSON：

```json
{"state":"pending","key":"<请求的 idempotencyKey>","commit":"<请求的 Git SHA>"}
```

成功时 `state` 改为 `succeeded` 并增加 HTTPS `runUrl`。以幂等键复用同一次测试部署，不能重试就创建新流水线；适配器需自行校验输入、目标环境及权限。插件会额外检查 Git 变更范围和各目标实际运行的 SHA。只注册你信任的绝对路径命令。

可选的 [云效适配器](scripts/yunxiao-test-ci.mjs) 只用于已有测试流水线。另建私有配置，包含 `organizationId`、`pipelineId`、`repository`、`environment`；执行环境提供 `ORCA_YUNXIAO_TEST_TOKEN` 或 `YUNXIAO_ACCESS_TOKEN`。默认读取专用测试分支 `orca-test/<SHA>`；仅在所有者明确允许时设置 `allowPublishTestRef: true`。其他平台实现同样的请求与回执协议即可。

### 可选：开发版外链采集

正常 GitHub 安装版以面板为入口。Orca 的 `plugin dev request` 不能调用已安装版 worker；需要此集成时，用同版本的独立源码目录执行 `orca plugin dev load . --json` 并按提示授权，在 `local.frontend-workflow` 面板操作。不要让已安装版和开发版同时调度；建议先在隔离工作区演练。

在协调 Bot 会话运行 `node <插件根>/scripts/coordinator.mjs new`，先读取返回的 Skill 路径，再按 [采集示例](examples/intake.example.json) 保存 `intake.json` 和对应资料文件。填实际来源、版本和状态；文件相对于返回的私有目录。然后运行 `node <插件根>/scripts/coordinator.mjs submit <UUID> --preview`，在 **协调需求** 预览并启动。去掉 `--preview` 则直接启动。用原编号重复提交会尝试恢复原需求，不复制工作区资料。

## 产物和排错

| 文件或状态 | 用途 |
| --- | --- |
| `00-task.md`、`workflow.json` | 需求投影、版本、阶段与审批记录；通过面板更新，不手改状态文件 |
| `runs/<阶段>/<运行 ID>/brief.md` | 派单简报，指定当前工作区、上下文、允许写入范围和证据形状 |
| `report.md`、`result.json` | 先写报告与证据，再原子写 result；记录运行 ID、阶段、结论和每目标的环境、版本、证据相对路径 |
| `80-owner-review.md`、`90-delivery.md` | 待决事项与交付归档；签收不会替代真实环境验证 |
| 派单拒绝或不明 | 先核对 Bot 是否暂停、原会话、终端和 `delivery.json`；确认原任务结束后再重开，避免重复派单 |
| 真实验证阻塞 | 看部署 SHA、测试数据权限、上报及入库证据是否齐备；不要用本地、Mock 或 HTTP 成功响应代替 |
| 结构化证据 | [阶段产物协议](docs/stage-evidence.md) 说明设计矩阵、视觉复核、测试批次和单路或双路对账 |
| 视觉对比 | 可复用项目对比工具。若当前项目已安装 Sharp，可运行 `node <插件根>/scripts/compare-png.mjs 设计.png 实测.png 差异.png`；有像素差异时退出码为 1 |

## 开发与自测

```sh
npm ci
orca plugin types . --json
npm run typecheck
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

Orca 的 check/test 在本机直接运行你信任的插件源码。测试夹具覆盖普通 Git 仓库澄清、双目标交付、单路/双路证据、CI 门禁、恢复和越界拒绝，不代表真实设计、部署或测量服务已通过。

MIT，见 [LICENSE](LICENSE)。
