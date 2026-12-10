---
name: requirement-spec
description: 从真实 PRD 和仓库资料整理前端澄清与实施 Spec。
license: MIT
---

# requirement-spec

1. 以任务卡中的 PRD 来源和版本为起点，读取实际内容，核对源码、已有用例和决议。用稳定验收项 ID 记录来源、影响模块、规则和可观察结果。
2. 澄清阶段提交待决问题、建议和影响，标明兼容行为；缺失或无权读取的资料写入报告。
3. 实施 Spec 引用已确认的澄清和适用的设计、API、埋点基线。生成简报指定的 `ownership.json`，列出业务、UI、测试脚本所需的仓库相对路径和重叠处，供联合审核。
