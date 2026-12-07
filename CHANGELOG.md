# Changelog

本项目的所有重要改动记录在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.0] - 2026-12-07

### 新增

- 暴露 Cordis 服务 `comfyuiCanvas`：别的插件可以 `ctx.get('comfyuiCanvas')` 直接调用画布的
  读、改、执行方法，并用 `onRun` / `onChange` 订阅「执行进入终态」和「工作流被写盘」。
  监听者抛出的异常会被吞掉并记为 warn，不会影响写盘和轮询本身。
- 新配置 `defaultZoom`、`nodeWidth`、`typeColors`：画布初始缩放、节点默认宽度、按数据类型的节点配色。
  由宿主经 `/comfyui-canvas/api` 的 `status` 下发给面板；数值越界夹回区间，非法颜色丢弃。

### 文档

- README 增加「工具参考（写给智能体）」：调用约定、`path` 解析、`revision` 语义、节点引用语法、
  控件值转换规则、逐个 op 与逐个工具的说明、报错对照表、推荐调用序列。
  文中每个 op 示例都在真实 ComfyUI 上跑过（13 项检查）。
- README 增加「给其它插件用（扩展接口）」：服务名、订阅方式、事件载荷字段。

## [0.1.0] - 2026-12-07

首个版本。

### 新增

- **右侧栏画布**：打开 `.comfy.json` / `.comfyui.json` 即渲染，支持平移缩放、拖动节点、拖拽连线、改控件值、旁路/静音、删除节点、从本机节点表添加节点。
- **执行与产物**：面板「运行」提交给 ComfyUI，进度走 websocket，产出缩略图在底部；每次执行写 `.comfyui/runs/<runId>/`（产物 + `run.json`）。
- **7 个智能体工具**：`comfy_status`、`comfy_nodes`、`comfy_models`、`comfy_workflow_read`、`comfy_workflow_apply`、`comfy_run`、`comfy_templates`。
- **op 语言**：`addNode` / `connect` / `disconnect` / `setWidget` / `setTitle` / `setMode` / `move` / `remove` / `duplicate` / `layout` / `highlight`。
- **模板系统**：内置起点模板 + 创建时按本机实际模型自动适配 + 导入已有工作流（UI 格式与 API 格式）。
- **乐观锁**：`revision` 防止智能体与面板互相覆盖。

### 设计约定

- 工作流文件是唯一真相，智能体、面板、ComfyUI 网页三条路径读写同一个文件。
- 视口存在浏览器 localStorage，执行记录写产物目录，都不回写工作流文件 —— 保证 `revision` 只随真正的编辑变化。
- 旁路按 ComfyUI 前端规则做类型直通；无可用直通输入时断开该连线，并在结果里说明，而不是把 `KeyError` 丢回给用户。
- 只连 `127.0.0.1`，不出网、不需要 API Key、不自动更换模型。

[Unreleased]: https://github.com/loser-student-3/dsh-comfyui-canvas/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/loser-student-3/dsh-comfyui-canvas/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/loser-student-3/dsh-comfyui-canvas/releases/tag/v0.1.0
