# Orca 前端交付 Bot 与 Skill 建设方案

适用基线为 `orca-front-dev-flow` v0.3.0（`ad6bf00`）和本机 Orca 1.4.300。

## 1. 建设目标与现状

保留现有六个可绑定角色和一个可选协调角色。为每个阶段登记职责、输入、Skill、实际工具、写入范围和通过条件。插件根据需求适用项选择依赖，在派单前确认 Bot 能用，在回收结果时验证证据是否满足该阶段的条件。

| 层 | 负责的事 | 现有机制与本次改造点 |
| --- | --- | --- |
| Bot | 指定执行身份、负责阶段、工作区和角色边界 | `bots/*/SOUL.md` 和面板 Bot ID 绑定已存在。补充角色的阶段依赖和回执规范。 |
| Skill | 描述可复用的操作顺序、校验规则和输出 | 当前仓库没有 Skill 清单或版本锁。采用 Agent Skills 的 `SKILL.md`、`scripts/`、`references/`、`assets/` 目录约定。 |
| 执行环境 | 提供 Git、项目工具、浏览器、MCP、Python CLI 和获准的访问身份 | `orca bot tools` 可以列出 Bot 的 MCP 工具及继承项。CLI 和浏览器仍需在实际执行环境中验证。 |
| Orca 插件 | 管理流程依赖、绑定、派单、测试部署和证据回收 | `src/plan.ts` 决定节点，`src/brief.ts` 生成简报，`scripts/dispatch.mjs` 传简报，`src/files.ts` 校验回执。新增 Skill 安装登记、就绪检查和阶段证据规则。 |

Orca 1.4.300 的插件清单将 `contributes.skills` 保留为空数组。`orca plugin install` 可分发插件仓库内的文件，现有安装流程仍需在 Orca 创建或复用 Bot、保存绑定，并在执行环境配置依赖。方案使用插件自己的依赖清单和安装助手，沿用现有 Bot 绑定和人工审核入口。 [现有安装说明](../README.md#安装和更新) · [Agent Skills 规范](https://agentskills.io/specification) · [Codex Skill 安装目录示例](https://developers.openai.com/api/reference/cli)

## 2. 逐 Bot 职责和依赖

表中「随包新增」指由本插件维护的 Skill。「团队包」指需要先取得维护方和分发授权的 Skill。「仓库优先」指调用业务仓库已有配置和命令，插件登记适用条件和证据。

| Bot / 现有节点 | 职责和交接物 | 必需或按条件启用的 Skill、工具 | 通过条件 |
| --- | --- | --- | --- |
| 需求与 Spec `requirement` · `clarify`、`spec` | 读取 PRD、源码、测试和已有决议。建立验收项 ID、影响清单和待决问题。实施 Spec 引用已确认的设计、API 和埋点基线，提交 `ownership.json`。 | 随包新增 `requirement-spec`，参考现有 `frontend-large-requirement-workflow` 的澄清与评审规范。使用 Git 和仓库只读检索。有外部 PRD 时配置对应只读连接。 | PRD 版本和关键结论可追溯。每条验收项有可观察预期。澄清草稿可交人工确认，实施 Spec 依赖已确认输入。写入范围通过联合审核后生效。 |
| 设计与视觉 `design` · `design`、`ui-build`、`visual` | 锁定 Figma Frame、设计版本、状态和视口。做 Token 与组件映射，按批准范围实现 UI，验收已部署页面。 | Figma 项目启用完整版 `figma-implement-design` 和 OpenDesign `token-map`、`critique-theater`；随包新增 `frontend-design-workflow` 串联。设计来源使用 Figma MCP 或获批的完整导出包。截图用仓库浏览器工具，Playwright 按需，Storybook 项目按需启用 `storybook-figma-validation`。 | 设计基线覆盖各目标和必验状态。UI 文件范围和组件复用可核查。视觉阶段按测试 SHA 提交设计、实测和差异图，尺寸和真实样式差异失败，渲染例外交人工确认。 |
| 前端开发 `development` · `contract`、`implement`、`integrate` | 核对契约版本、权限和错误语义，维护业务逻辑及契约 Mock。集成 UI、业务和测试脚本，按授权生成本地测试提交。 | 随包新增 `frontend-implementation`。API 适用时启用随包新增 `api-contract-review`，REST 用项目已有 OpenAPI 校验或生成器，其他接口用项目已有协议。包管理器、类型检查、Lint、单测和构建均仓库优先。 | 契约列出字段类型、可空、权限、错误、兼容性及适用的分页、并发和幂等。实现和 Mock 执行定向检查。集成对照 `ownership.json`、实际 diff 和测试 SHA。`deploy` 由插件 CI 适配器执行。 |
| QA 与 E2E `qa` · `cases`、`scripts`、`e2e`、`regression` | 把验收项映射到用例和脚本，验证真实联调及回归。涉及埋点时将同一操作批次交给验收 Bot。 | 随包新增 `frontend-qa`；已有 E2E runner 优先，采用 Playwright 时启用 `playwright` 团队包或受审上游包。双路场景选择一个经验证的采集实现，支持仓库拦截或受审 CDP 采集。 | 每个用例有验收项、端、状态、操作和用户可观察断言。分别提交适用的 Mock、真实 API、E2E 和回归回执。失败附可复现断言和脱敏 trace。埋点交接带批次、会话、时间窗及采集边界。 |
| 埋点验收 `analytics` · `tracking`、单路 `analytics` | 维护版本化埋点口径，确认触发、身份、属性、预设字段、去重、正反例及测试数据源。复用 QA 样本做单路入库验证。 | 随包新增 `tracking-acceptance`。神策来源使用团队包 `sensor-cli`，观鹿来源使用 `snowplow-db`，阶段按实际来源选择。项目明确要求元数据验证时，在 `tracking` 执行对应的只读字段检查。 | 口径由负责人确认。单路按事件 ID 或已批准的稳定键验证浏览器与目标入库，逐目标提供 `analytics-browser` 与 `analytics-ingestion`。 |
| 双路埋点对账 `analytics-parity` · 双路 `analytics` | 复用 QA 同批浏览器样本，同时查询神策和观鹿，逐事件、字段、身份做四端比对。 | Z/V 双路同时要求团队包 `sensor-cli`、`snowplow-db`、`validating-analytics-end-to-end-parity`。QA 负责实际采集，两个仓库连接使用各自测试只读权限。通用双数据源项目可登记自己的适配器组合。 | 同批同端同 SHA 满足四端严格验收，提交 `analytics-browser`、`analytics-ingestion`、`analytics-secondary-ingestion` 和 `analytics-parity`。字段与入库证据不足时停在本节点。 |
| 可选协调 `coordinator` · 开发版外链采集 | 从用户提供的授权链接采集资料，按真实编号和来源版本登记，回读提交结果。 | 随包新增 `requirement-intake`。使用现有 `scripts/coordinator.mjs`，按来源配置对应只读连接，复用本机项目白名单。 | 同编号补资料走已有流程，预览与提交明确，记录缺口及来源版本。普通面板录入由插件直接处理。 |

安装依赖按阶段解析。仅 PRD 澄清需要需求 Bot 和基本仓库工具。无 UI 时无需 Figma、OpenDesign 或视觉浏览器。有 UI、无埋点时无需数仓连接。双路项目仍由 `analytics` 确认埋点口径，由 `analytics-parity` 执行最终对账。 [现有节点和角色分配](../src/plan.ts) · [OpenAPI 规范](https://spec.openapis.org/oas/latest.html) · [Playwright 测试实践](https://playwright.dev/docs/best-practices) · [Snowplow Schema](https://docs.snowplow.io/docs/fundamentals/schemas/)

## 3. Figma Bot 的实现与视觉验收

首版建议采用 `nexu-io/open-design` 的两个可独立审查的 Skill，分别用于 Token 映射和设计复核。插件适配 Skill 将 Figma MCP 或完整导出包整理为映射输入，将输出对应到业务仓库真实组件及 Token。当前本机同名 `figma-implement-design` 是目录说明，完整实现流程选用可核对的上游包。OpenDesign 桌面版和完整迁移场景可作为后续接入项，届时单独验证运行时、授权和数据流。 [Figma MCP 工具](https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/) · [完整版 figma-implement-design](https://github.com/openai/skills/blob/main/skills/.curated/figma-implement-design/SKILL.md) · [OpenDesign Token Mapping](https://github.com/nexu-io/open-design/blob/main/plugins/_official/atoms/token-map/SKILL.md) · [OpenDesign Design Review](https://github.com/nexu-io/open-design/blob/main/plugins/_official/atoms/critique-theater/SKILL.md)

1. **锁定设计基线。** `design` 记录 file key、node ID、版本或可复验的导出指纹、目标端、Frame 状态、设计原图、字体、资源、组件变体和 Token。Figma MCP 启用时读取设计结构、原图和可用的 Code Connect 映射。Figma 无法访问时，接受负责人确认的同版本完整导出包。导出包应含必验状态原图、尺寸、布局或标注、字体、资源和 Token。只有单张截图且不足以还原必验状态时，列出缺项并阻塞。
2. **映射并实现。** `ui-build` 用 OpenDesign `token-map` 处理颜色、排版和间距等语义，记录 Figma 值、仓库目标 Token/组件、可复查出处，以及未映射原因。使用完整版 Figma 实现 Skill 读取设计路线所需输入，按实际框架和已批准路径实现，复用组件及样式，执行本地类型检查或组件预览。未映射的重要样式交设计负责人决定。导出路线用插件适配 Skill；完整版 Figma Skill 依赖在线 MCP 的步骤由导出证据对应。
3. **浏览器实测。** `visual` 在已核验 SHA 的测试环境执行，按需求矩阵固定浏览器版本、viewport、DPR、字体加载、测试数据、动画和交互状态。逐状态保存设计、实测、差异图及实际尺寸、颜色、字体、间距和 Token。采用项目现有对比器，或按现有约束使用 `scripts/compare-png.mjs`。本地 Storybook 截图可用于实现自查，完整交付用部署页证据。 [Playwright 视觉比较](https://playwright.dev/docs/test-snapshots)
4. **设计复核与验收。** 用 OpenDesign `critique-theater` 复核布局、品牌、内容和可访问性。按适用的 WCAG 2.2 AA 条款核对键盘、焦点、可访问名称、对比度、触控目标等，用浏览器可观测结果记录。验收阶段产出问题清单，代码修复回到获批的 `ui-build` 节点。阈值在验收前确定并记录在基线里。实际布局或 Token 偏差记 `failed`；同引擎复拍与差异图能定位的纯渲染偏差提交人工确认；缺关键设计或部署证据记 `blocked`。 [WCAG 2.2](https://www.w3.org/TR/WCAG22/) · [现有视觉证据约定](../src/brief.ts)

用筛选弹窗演练时，假设审核选择 PC/WAP 两端和默认、选中、无结果三个状态，则预期六组设计、实测、差异图。QA 验证键盘关闭、焦点归还、查询结果和关闭重开等已批准交互。设计 Bot 补齐整个矩阵后提交整体验收。

## 4. 神策与观鹿同批四端对账

### 4.1 输入、采集和查询

1. **口径**。`tracking` 记录事件名、触发与禁止条件、属性类型、字段路径、适用端、匿名与登录身份、字段转换、去重语义、入库 SLA、应有与禁止事件。项目配置显式登记神策测试别名和实际项目、观鹿库表及站点/环境过滤、时区和字段映射。Z/V 方案使用 `sensors_event_id` 原值配对。测试路由从项目配置和实际部署读取，遇到未知环境、无权限或定义冲突时阻塞。
2. **采集**。QA 先监听再开始目标操作，覆盖首访、重试、异步队列或跳转等已批准场景。用同一个 `captureId` 记录目标、部署 SHA、会话、用例、操作区间与采集全程。两路原始请求分别落在 Git 外私有目录，工作流中留脱敏索引、完整性状态和访问受控的证据引用。重发请求和事件数量都保留。双路 Bot 复用该批样本，采集不全时由 QA 成对补跑并创建新批次。
3. **神策入库**。使用 `sensor-cli` 的 `doctor` 或 `ping` 核查指定测试项目，再按事件 ID、事件名、分区/时间窗执行只读查询。输出实际项目、时间条件、是否完整和命中条数。HTTP 成功后仍检查神策查询流的实际结果状态和截断标记。
4. **观鹿入库**。使用 `snowplow-db` 的 `ping` 和只读 schema 查询核实实际库表、时间列、单位、时区与字段，再按同批 ID、站点/环境条件和时间窗查询 ClickHouse。使用有界查询和获准的只读测试数据集。两库都补查所测会话的额外事件，避免只检视交集。
5. **合并**。比较浏览器神策、浏览器观鹿、神策入库、观鹿入库四份事件明细。保留各来源条数、字段路径、映射规则、布尔和数值类型、缺字段、`null`、空字符串、匿名及登录身份。两侧字段语义等价需要映射契约依据。将 SDK 系统事件、缺 ID 事件、传输重试和重复入库按已确认口径逐项判断。 [ClickHouse HTTP 接口](https://clickhouse.com/docs/interfaces/http) · [Snowplow 事件与 Schema](https://docs.snowplow.io/docs/fundamentals/schemas/)

### 4.2 通过标准与示例

| 判断 | 四端示例（浏览器神策 / 浏览器观鹿 / 神策入库 / 观鹿入库） | 条件 |
| --- | --- | --- |
| `passed` | `1 / 1 / 1 / 1` | 经批准的 Z/V 严格模式下，每个预期事件四端原值相同、各一条、应比字段和身份一致。必验场景齐全且有有效样本。 |
| `failed` | `1 / 1 / 1 / 0` | 已取得完整查询证据，且超过确认的入库 SLA。确定的多报、重复、属性或身份差异同样失败，两侧都缺应有事件也失败。 |
| `blocked` | `1 / 1 / 1 / 未查明` | 无权限、超时、截断、等待入库窗口、关联键或字段契约未确认。保留已证实的失败，注明仍缺的证据。 |

Z/V 严格模式按团队对账 Skill 的现有规则判定，HTTP 204、请求计数和数据库计数分别记录。如果其他项目明确允许传输重试后只入库一次，可为该项目定义相应通过条件。Z/V 严格规则的变更走口径确认。

每目标提交浏览器两路样本摘要、神策明细、观鹿明细、四端差异表。差异表含脱敏关联 ID、用例/步骤、各端数量、预期字段路径、实际字段路径和结论。受控原件用同一批次标识追溯，聚合状态在完整差异表回读后生成。

## 5. Skill 如何随插件交付并在 Bot 中启用

### 5.1 分发策略

| 来源 | 放在哪里 | 版本与启用方式 |
| --- | --- | --- |
| 插件自维护 | 插件 `skills/<skill>/`，包含完整 `SKILL.md` 与引用资料 | 随 Orca 插件版本发布。插件进程提供可读文件，派单使用锁定的路径和摘要。 |
| 公共上游 | 锁文件登记具体仓库、子目录、已审核 commit 和内容摘要。按需下载完整 Skill 到本机受管理目录 | Figma 完整包、OpenDesign 两个 Skill。保留许可证和来源；运行时采用相对路径解析同包资产。 |
| 企业内部 | 由维护方用私有制品或 Git 发布。首次实施可从本机明确指定的完整目录导入 | `sensor-cli`、`snowplow-db`、`validating-analytics-end-to-end-parity` 及团队浏览器 Skill。导入先检查整个包的依赖、内部地址和分发许可；敏感环境配置由本机权限层提供。 |
| 业务仓库 | 项目现有配置、锁文件、测试入口及批准的仓库级 Skill | 使用当前 worktree 版本，对齐仓库 `AGENTS.md`、CI 及测试框架。项目能力登记在项目级配置。 |

建议新增 `skills/catalog.json` 管理 Skill ID、分发类型、许可证和兼容信息，`skills/skills.lock.json` 固定来源 commit、路径和整包摘要。`bots/<role>/skills.json` 写角色、阶段、必需依赖、条件和可选项。项目配置只选择受支持的来源类型、适用项和适配器。定制节点只能选择已登记的依赖。以下是拟新增的双路角色清单示例，插件通过锁文件将 Skill 名解析为具体版本。

```json
{
  "role": "analytics-parity",
  "stages": {
    "analytics": {
      "when": { "analyticsMode": "parity", "adapter": "sensors-guanlu" },
      "requiredSkills": ["sensor-cli", "snowplow-db", "validating-analytics-end-to-end-parity"],
      "requiredTools": ["python3", "sensors-test-query", "guanlu-test-query"]
    }
  }
}
```

### 5.2 安装、绑定与检查

1. **安装 Orca 插件。** 沿用 `orca plugin install keleen/orca-front-dev-flow@<已发布版本> --json` 及 Orca 的正式授权。用户开启需要的能力后，面板列出所需 Skill、工具和未满足的项目条件。
2. **安装 Skill。** 计划新增 `scripts/setup-skills.mjs`，支持 `plan` 预览、`install` 安装、`verify` 校验。默认只装选定角色和节点所需依赖。完整目录先进入临时目录，校验来源、摘要、`SKILL.md` 和相对引用，再原子落到插件管理的本机版本目录。相同版本的并发安装复用同一个目标。用户 Skill 同名但不同内容时显示冲突，保留原目录和可用版本。
3. **让 Bot 读取。** 首版在实际派单中提供锁定的 `SKILL.md` 路径，并明确要求读取和执行对应流程。为同机 Codex 交互会话提供可选原生发现方式，安装到目标项目的 `.agents/skills/<skill>/` 或实际执行用户的 `~/.agents/skills/<skill>/`，在该 Bot 新会话中验证发现。项目方式只在明确选择时写入项目目录。内部 Skill 原有 `~/.codex/skills` 示例路径改由插件适配层传入实际目录，相对引用的三个埋点 Skill 在同一版本集合中验证。 [Codex 项目与用户 Skill 目录](https://developers.openai.com/api/reference/cli)
4. **配置工具与权限。** 设计 Bot 配 Figma 只读访问和已验证的 Frame。QA 与设计配置项目浏览器和适用字体、测试环境；埋点 Bot 分别配置神策项目 API key 和观鹿只读访问。CLI 依赖 Python 并由本机环境或各工具支持的私有文件提供凭据。`orca bot tools --bot <名称> --json` 用于确认 MCP 的 Bot 可见性与继承项。共享系统用户的 Bot 可能继承同一工具或访问相同文件。需要强隔离的项目应配置独立运行身份或隔离执行器，并以服务端限定的项目、库表、测试环境为权限边界。当前 `SOUL.md`、目录和派单允许范围属于行为约定，集成检查再核实际 diff。
5. **在同一个 Bot 做最小能力验证。** Skill 检查涵盖真实路径、摘要、`SKILL.md`、引用和脚本入口。Figma 检查实际 Frame 能读取，QA 检查能访问登记测试站、执行浏览器并生成最小产物，分析检查测试别名和只读连接。能力验证只证明可执行。业务验收取用本次测试的真实证据。就绪结果按 Bot、工作区/目标、配置修订和 Skill 摘要记录。重绑、版本变化和授权失败应刷新对应结果。
6. **更新与回滚。** 新版本安装到新目录，验证成功后切换活动版本。运行中的任务持有原快照，保留旧版本依赖以支持复验。已建需求通过显式升级切换 Skill 或配置并重新核验受影响节点。卸载只移除插件管理且没有运行引用的安装资源，保留用户已有 Skill、凭据和业务证据。旧版本回执可读，旧阶段走原绑定和审批记录。升级失败可以切回上一个已验版本。

### 5.3 派单注入与证据校验

解析顺序为 **流程节点 → 项目适用条件 → 角色及 Bot 绑定 → 锁定的 Skill 和工具 → 实际工作区及证据门槛**。例如双路 `analytics` 简报写入 `analytics-parity` 的实际 Bot ID、QA 原批次、部署 SHA、只读项目标识、版本化的三个 Skill 路径和四类证据要求。新任务只注入当前阶段必要的 Skill 路径、触发条件和预期产物，完整说明由 Bot 按需读取。实际凭据留在执行环境。

调度器在派单前检查绑定和依赖就绪。缺依赖时给出角色、节点、原因及修复入口。已就绪的独立节点可继续，依赖缺口的后续节点等待。开始运行后，把 Skill 清单摘要、工作区、资料修订、部署 SHA 和产物协议写入本次记录。Bot 先写报告和证据，最后原子写 `result.json`。插件复用现有路径、目标端、部署 SHA 和证据种类校验，并新增视觉矩阵及埋点回执检查。条件允许时从脱敏明细复算四路计数，验证 capture ID、时间窗、项目和版本，校验无缺项、无未声明的容差。人工审核继续使用现有审批入口。

## 6. 实施顺序与代码落点

| 阶段 | 主要工作与代码落点 | 验收出口 |
| --- | --- | --- |
| P0 建立清单 | 逐角色补 `bots/*/SOUL.md` 与拟新增 `skills.json`，建立 Skill 清单、版本锁和随包入口。清点本机团队 Skill 的真实包与维护方。 | 七个角色都有输入、责任、阶段依赖和证据条款。仅澄清所需依赖最小。能查到所有公共依赖的上游路径，团队依赖获准后锁定。 |
| P1 安装与派单 | 新增安装助手与就绪检查。`src/plan.ts` 提供阶段，`src/worker.ts` 负责准备状态和快照，`src/brief.ts` 按阶段注入，`scripts/dispatch.mjs` 沿用简报发送，`src/panel.tsx` 展示版本和阻塞项。 | 同一版可重复安装，冲突时可追查，重绑能识别工具缺口。测试覆盖人工派单、自动派单和恢复，防止错误依赖跳过或重复触发。 |
| P2 Figma Pilot | 走设计基线、UI 改动、部署和测试环境视觉。引入 OpenDesign 两个 Skill，选一个已授权、包含多端和多状态的具体需求。 | 能定位原始 Frame/版本并输出 Token 对照表。测试 SHA 与截图一致；故意改错的 Token、缺图或错版本能触发相应失败。Figma 导出包路线完成一次复验。 |
| P3 神策＋观鹿 Pilot | 完善 E2E 的采集交接和 `src/files.ts` 的结构化对账校验。先用合成夹具跑四端正常、漏报、重报、错字段和查询截断，再选 Z 或 V 的真实双路测试项目验收。 | 同一批真实 E2E 事件可由两个 CLI 按原值关联，SHA、目标和项目一致。合同内失败可定位到来源与字段，权限缺失不计为零条。 |
| P4 全角色与发布 | 补齐需求、开发、QA、单路埋点和外链采集的端到端覆盖。更新 README 安装说明、项目示例和版本升级说明。 | 普通 Git 仓库澄清、完整单端交付、多目标、单路/双路、旧记录打开以及升级回滚通过。以同一锁定发布版复跑。 |

实施默认沿用现有插件测试入口 `orca plugin validate . --json`、`orca plugin check . --json`、`orca plugin test . --json`、`npm run typecheck`。测试优先复用仓库已有夹具，新增覆盖集中在包摘要、阶段路由、证据完整性和失败恢复。 [当前开发与自测说明](../README.md#开发与自测)

## 7. 发布验收与需要确认的事项

| 验收项 | 预期结果 |
| --- | --- |
| 安装与来源 | 新环境从插件包与授权源安装锁定依赖，失败可恢复。仅启用澄清时无需接入 Figma、浏览器或数据仓库。 |
| 派单与恢复 | 七个角色按职责交接。未就绪节点显示明确原因，独立节点继续。重复提交或进程中断复用现有运行状态。 |
| 视觉实测 | 至少一个真实已授权 Figma 需求按目标端和状态完成从设计到测试部署的证据链。导出路线额外保留来源和版本证据。 |
| 双路实测 | 至少一个真实 Z/V 测试场景完成四端原值核验及字段对照。合成异常样本触发各自的结论和定位信息。 |
| 版本与权限 | 错目标、错 SHA、越界写入、Skill 摘要不符、证据缺失和环境无权限均有回归覆盖。插件版本、Skill 依赖和结果可回读。 |

实施前由插件维护者确认 OpenDesign 采用上述官方仓库及具体审核版本，埋点维护者确认团队 Skill 分发入口、测试项目和允许访问的库表，设计负责人确认试点 Frame 和视觉口径，QA 确认测试 URL、场景、账号及数据，业务负责人在现有面板批准 Spec 和交付。本文仅完成方案设计，真实 Figma、测试部署与双库验证列为实施验收项。
