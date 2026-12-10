---
name: frontend-design-workflow
description: 建立前端设计基线，映射组件与 Token，验收测试部署的视觉矩阵。
license: MIT
---

# frontend-design-workflow

- 设计基线按目标与状态记录源标识、版本或完整导出指纹、设计原图、尺寸、布局、字体、资源、组件变体、Token 和预先确认的阈值。Figma MCP 路线补充 file key、node ID 与可用的 Code Connect。导出路线检查同版完整包及来源确认；关键素材不足交付 blocked。
- UI 实现先用已分配的 Token 映射 Skill（如适用），记录 Figma 值、真实项目 Token/组件、出处和未映射理由。对照完整 Figma Skill 或已批准导出材料，按文件分工实现并运行仓库检查。关键映射差异提交负责人。
- 视觉验收复用锁定矩阵。固定部署 SHA、浏览器、视口、DPR、字体、数据与动画。逐状态产出设计、实测、差异图和布局、字体、颜色、间距及 Token 实测。设计复核记录适用的键盘、焦点、名称、对比度和触控目标检查。
- 布局、实际 Token 或尺寸偏差记 failed。可复现的纯渲染偏差提交同引擎复拍和理由用于人工确认，缺少来源或部署证据则 blocked。按简报中的结构化证据协议逐项填报。
