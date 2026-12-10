---
name: api-contract-review
description: 核对前端使用的 API 契约、兼容性和 Mock 对应场景。
license: MIT
---

# api-contract-review

- 确认接口方提供的版本、协议、类型、可空字段、权限、错误和兼容性；明确分页令牌、并发条件、幂等键的适用性和语义。
- 使用仓库已采用的 OpenAPI 校验、生成客户端或其他协议工具。将契约规则关联到验收项、Mock 状态和真实联调项。
- 将资料版本、入口、命令和结果写入报告。等待原有审批流程解决未确认的契约和冲突。
