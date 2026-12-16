---
name: cove-computer-use
description: 使用 CoveStack 内置的 macOS Computer Use MCP 工具（desktop_*）查看屏幕与操控桌面应用；网页操作优先使用 tabbit_*，仅在需要操作原生桌面软件时使用 desktop_*。
---

# macOS Computer Use 操作指南

## 优先级原则
1. **网页与浏览器任务** → 优先使用 `tabbit_diagnose` / `tabbit_open` / `tabbit_run`（DOM 级精准且不抢占鼠标焦点）。
2. **代码与文件任务** → 优先使用文件读写与终端命令。
3. **原生桌面软件 GUI 操作**（如 Finder、微信、企业微信、Slack、Figma 桌面端等）→ 使用 `desktop_*` MCP 工具。
4. **只读角色（`read_only`）约束**：若当前角色为只读权限，仅可调用 `desktop_status` 与 `desktop_screenshot` 查看屏幕现场，请勿尝试 `desktop_click` / `desktop_type` / `desktop_key` / `desktop_scroll` / `desktop_open_app`（写操作会被后端拦截）。

## 标准闭环步骤
1. `desktop_status()`：检查辅助功能权限（`accessibilityTrusted`）、屏幕逻辑分辨率（`screenWidth` x `screenHeight`）与当前前台应用。
2. `desktop_screenshot()`：截屏并直接内联返回 PNG 图像（同时返回本地路径备用），看图定位目标控件的**逻辑像素坐标**。
3. 执行动作：
   - `desktop_open_app({ appName: "Notes" })` 切换或打开应用
   - `desktop_click({ x, y, mode: "left" | "right" | "double" })`
   - `desktop_type({ text: "支持中英文输入" })`
   - `desktop_key({ combo: "cmd+v" })`（支持 `enter`、`escape`、`tab`、`cmd+c`、`cmd+v` 等）
   - `desktop_scroll({ x, y, dx: 0, dy: -200 })`
4. 操作后再次 `desktop_screenshot()` 核实结果；遇到支付、登录密码或高危破坏操作前必须停下来请用户确认。
