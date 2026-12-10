# 阶段产物协议

派单简报给出协议、目标、部署 SHA、上游运行、报告路径和获批写入范围。JSON 文件均使用 UTF-8，根对象带 `"version": 1`。先写业务报告及各文件，再通过临时文件和重命名原子写入 `result.json`。在 `checks[].files` 用相对本次产物目录的路径登记证据。工作流仅读取不含符号链接的路径。

每个测试检查使用 `environment: "test"` 和实际 SHA。检查失败时填写 `failed`，保留可复现证据。缺少资料、授权、完整查询或入库窗口时填写 `blocked`，在报告记录已证实的问题与待补证据。工具、登录或连接失效时在 `blocked` 回执加 `capabilityBlocked: true`。

## design-baseline

提交 `design-baseline.json`，每个目标的 `design-baseline / design` 检查关联这个文件和所属状态的原图。

- `source` 包含 `kind`、`reference`、`revision`。`kind` 对应本次路线的 `project`、`figma` 或 `export`。Figma 增加 `fileKey`、`nodeId`，在报告记录可用的 Code Connect。导出增加 `exportDigest`（完整包 SHA-256）和 `approval`（同版本导出审批出处）。
- `frames` 每项包含 `target`、`state`、`image`、原图像素 `width` 和 `height`、`viewport: {width,height,dpr}`、`fonts`、`resources`、`components`、布局或标注出处 `layout`、`measurements` 和 `maxDiffRatio`。字体、资源和组件为字符串数组。
- `measurements` 包含 `layout`、`spacing`、`colors`、`typography` 与 `tokens` 五组键值对象。明确单位、固定可观察属性与读数。批准视觉口径时确认每端必验状态、要测属性及像素阈值（0 到 1）。

## token-map

提交 `token-map.json`，使用 `baselineRunId` 引用设计运行。每目标的 `static / local` 检查关联该文件和实际检查。 `mappings` 每项含 `target`、设计来源 `source`、实际项目 `repository` 和可回查出处 `evidence`。如仓库没有对应值，填 `repository: null` 和 `reason`。重要样式标 `important: true` 并记录负责人批准出处 `approval`。

## visual

提交 `visual.json`，根字段为 `sha`、`baselineRunId` 与 `frames`。每状态一条 `visual / test` 检查，关联 `visual.json` 及该状态的设计、实测、差异 PNG。

- 每项包含 `target`、`state`、浏览器名称和版本 `browser`、数据标识 `fixture`、`viewport`、`fontsReady: true`、布尔值 `animationsDisabled`、`measurements`、`differentPixels` 和 `files: {design,actual,diff}`。按设计基线记录同字段的实际观察值，使用同一份原图。报告登记实际对比器、运行参数和设计复核。
- `accessibility` 按 `keyboard`、`focus`、`name`、`contrast`、`touch-target` 分别填写 `{status,detail}`。状态为 `passed`、`failed` 或 `not-applicable`。附对应操作、读数或适用性原因。
- 仅纯渲染差异可交人工复核。超像素阈值且布局、间距、字体、颜色、Token 均符合时，该状态检查用 `review`，并在矩阵项加入 `renderingReview: {reason,browser,repeat,diff,differentPixels:0}`。复拍图与同引擎差异图也关联到该状态的检查。整体回执使用 `passed` 进入既有视觉人工审批，同一状态存在真实偏差时使用 `failed`。

## tracking

提交 `tracking.json`，每目标建立 `tracking-baseline / local` 检查并关联该文件。根字段为 `mappingVersion`、`correlationKey`、`slaSeconds` 和 `targets`。报告逐项记录触发、禁止条件、去重、身份转换、事件与属性版本及适用目标。由负责人先确认口径，再开始实际采集。

- `targets` 每项为 `{target,cases}`。用例为 `{id,expected,forbidden,ignored}`。 `expected` 记录这个用例实际应触发的事件，`forbidden` 为禁止的事件名。可选的 `ignored` 对明确批准单列的 SDK 或传输入口写 `{event,allowMissingId,reason}`。保留这些事件的源明细并单列计数。
- `expected` 每项为 `{event,count,fields}`，`count` 是不同关联值的预期触发次数。 `fields` 每项为 `{field,type,paths,nullable?,expectedValue?}`，其中每个事件必须映射 `identity`，可用对象保留需要严格对照的多个身份字段。
- `type` 可用 `string`、`number`、`boolean`、`object`、`array`、`null`。 `paths` 键为 `browser-primary`、`primary`，双路加 `browser-secondary` 与 `secondary`。路径是来源字段的实际地址。报告记录不同字段映射为同一语义的依据及规范化规则。

## capture

真实 E2E 使用同一批操作捕获所有配置链路，各目标的 `e2e / test` 检查关联 `capture.json`。文件根字段为 `sha`、`mappingVersion`、`correlationKey`、`keyMode`、`batches`。Z/V 用 `keyMode: "raw"` 严格配对，其他项目可按获准口径用 `stable-redaction`。

- 每批含 `target`、唯一 `captureId`、同一脱敏 `session`、`startedAt`、`endedAt`、`actionFrom`、`actionTo`、`complete: true`、已执行用例 ID 数组 `operations` 和 `browser`。各时间使用 ISO 8601 UTC。先监听再开始目标操作。
- `browser` 按来源 `browser-primary` 和适用的 `browser-secondary` 提供 `{privateRef,complete,requestCount,eventCount,events}`。把浏览器原包留在 Git 外的私有目录，`privateRef` 是可追溯的受控索引。分别保留请求和事件计数，保留真实重试。
- 各来源的 `events` 记录 `{id,operation,event,fields}`。 `operation` 是用例 ID。 `id` 用关联原值或批准的稳定脱敏标记，缺 ID 记录 `null`。 `fields` 用契约字段名索引，每项含实际 `{path,value}`。缺字段时省略该键。各来源内外按同一规则脱敏身份，保留值类型、null 和空字符串差异。

## analytics

从已经验收的 E2E 原批次回读 `capture.json`，按指定测试只读别名完成同会话查询。 `reconciliation.json` 根字段为 `sha`、`mappingVersion`、`correlationKey`、`captureRunId`、`targets`。每个目标记录 `{target,captureId,session,ignoredCounts,sources}`。 `ignoredCounts` 记录各来源按已批准规则单列的计数，无排除事件时各来源填 0。 `sources` 按 `browser`、`primary` 与适用的 `secondary`、`parity` 分别填独立 JSON 路径。

各独立 JSON 都包括 `version`、`sha`、`mappingVersion`、`correlationKey`、`target`、`captureId`、`session`。

| 来源 | 对应检查 | 独立 JSON 的业务字段 |
| --- | --- | --- |
| browser | analytics-browser | `eventCounts` 按浏览器链路列实际事件数。检查同时引用 `reconciliation.json` |
| primary | analytics-ingestion | `alias`、实际 `dataset`、`timeField`、`timeUnit`、`timezone`、`filter`、UTC `from` / `to` / `queriedAt`、`complete`、`truncated`、`includesSessionExtras`、`eventCount`、`events`（与采集事件同形） |
| secondary | analytics-secondary-ingestion | 同主测试源，使用次源配置和实际结果 |
| parity | analytics-parity | `rows` 逐关联值记录 `{id,operation,event,counts,status,differences}`。 `counts` 依照字段规则的四端键分别计数。失败和待查的行在 `differences` 中记录端、期望/实测字段路径、值与结论 |

完整查询含该会话的额外事件，核对查询流状态和是否截断，覆盖已登记采集窗口和入库 SLA。插件按同批明细复算数量，对照字段类型、路径、身份、一致性及明确审批的单列规则。Z/V 的每个预期关联 ID 四端均只允许一条，通用项目可在已批准口径中允许浏览器传输重试后只入库一条。未查询或不可读时用 `blocked`，保留已证实差异。达到 SLA 后已证实的多报、漏报、重复、字段或身份偏差用 `failed`。
