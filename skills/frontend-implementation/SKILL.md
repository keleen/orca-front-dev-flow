---
name: frontend-implementation
description: 按审核后的前端 Spec 实现、维护 Mock，并核对集成变更和待部署提交。
license: MIT
---

# frontend-implementation

1. 从批准的 Spec、验收项和文件分工定位改动；复用仓库组件、客户端、生成器、包管理器和检查入口。
2. 按已确认的 API 契约实现 Mock，并覆盖适用的权限、并发、分页和错误。记录定向检查命令、目标、运行结果和用例。
3. 集成时核对全部实际 diff 与文件归属、共享路径及检查证据。仅按简报授权准备本地测试提交，记录提交 SHA。CI 适配器负责测试部署。
