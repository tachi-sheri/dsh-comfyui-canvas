# dsh-comfyui-canvas

DeepSeek Harness（DSH）插件：把**本机** ComfyUI 的工作流搬进对话。右侧栏是一张可拖、可连、可改值的画布，智能体工具改的是同一个 `.comfy.json` 文件，画布上点「运行」就能出图。

不经过任何外部服务，不需要 API Key，全程只连 `127.0.0.1`。

## 它解决什么

ComfyUI 本身很好用，但工作流是「打开网页、点节点、改参数、排队、看出图」的手工活。这个插件把这条链路接到对话里：

- 你说「步数调到 12、换个种子再跑一张」，智能体直接改同一个工作流文件并提交执行；
- 它跑出来的图落回工作区，面板里能看，智能体也能接着用这张图；
- 你自己也能在画布上拖节点、连端口、改控件 —— **三条路径（智能体、面板、ComfyUI 网页）读写的是同一个文件**，不会出现「两套状态」。

## 特性

- **不绑定任何一条固定管线**：节点表和控件默认值来自本机 `/object_info`，你装的自定义节点、新模型都会自动出现在可选项里；工作流可以是任意拓扑。
- **工作流文件即真相**：面板和智能体改的是 ComfyUI 自己的 UI 工作流 JSON，同一个文件在 ComfyUI 网页里也能直接打开。
- **7 个 `comfy_*` 工具**：查状态、查节点、查模型、读图、改图、跑图、管模板。
- **乐观锁**：改图带上 `revision`，期间文件被别人改过就拒绝，不会互相覆盖。
- **运行记录不污染工作流**：视口（平移/缩放）存在浏览器本地，执行记录写 `.comfyui/runs/<runId>/`，都不回写工作流文件 —— 否则你每拖一下画布，revision 就变一次，智能体手上的锁就废了。
- **模板可跨机器**：创建模板时会把模板里本机不存在的模型文件名自动换成本机同目录下的候选，并在结果里说明换了什么。

## 安装

从本地目录安装（DSH 桌面版：**设置 → 插件 → 添加插件**，选择仓库目录），或在会话里让智能体执行：

```text
plugin_manager install_bundle  target: <本仓库的绝对路径>
```

插件声明了 `dsh.bundle.patch`，安装后 profile 会多出一行 `comfyui-canvas`。首次安装不需要重启；替换已装包的代码需要重载插件才会加载新的模块。

## 前置条件

- **DSH 桌面版**（需要 `tools`、`webServer`、`sessions`、`sandboxPolicy` 四个宿主服务）；
- **本机已经装好 ComfyUI**，并能用 `http://127.0.0.1:8188` 起来：

  ```bat
  python main.py --listen 127.0.0.1 --port 8188
  ```

  插件**不会**替你拉起服务 —— 启动脚本、显存策略、模型目录都该由你掌握。离线时面板和工具会直接说清楚。

## 快速开始

工作流文件用 `.comfy.json` / `.comfyui.json` 结尾（扩展名就是「这是个 ComfyUI 工作流」的标记）。在右侧栏打开这类文件，就会用这张画布渲染。

没有现成文件时，可以让智能体搭一张，或者从模板新建：

```text
comfy_status                                   # 先确认服务在不在
comfy_models  folder: "diffusion_models"       # 看本机真实的模型文件名
comfy_nodes   action: "search", query: "qwen"  # 看本机有哪些节点
comfy_templates action: "create", template: "qwen-image-t2i", path: "work/demo.comfy.json"
comfy_run     path: "work/demo.comfy.json"
```

想临时换提示词又不想改文件：

```text
comfy_run  path: "work/demo.comfy.json"
           overrides: [{ op: "setWidget", id: "#4", name: "prompt", value: "a red fox in snow" }]
```

## 画布

- 平移/缩放，拖动节点，从输出口拖到输入口连线，点连线再按 Delete 断开；
- 改控件值（文本/数字/下拉/勾选），节点右上角的「旁路」把节点切到旁路（执行时跳过它，上游按类型直通），`×` 删除；
- 「+ 节点」从本机 `/object_info` 里搜节点加进画布，落在当前视口中央；
- 「运行」提交给 ComfyUI，进度条走 websocket，产出的缩略图在底部，点开看大图；
- 智能体用 `highlight` 指哪几个节点，画布会描一圈金边。

## 智能体工具

| 工具 | 作用 |
|---|---|
| `comfy_status` | ComfyUI 在不在、队列、显存；当前工作流能不能执行、缺哪些节点 |
| `comfy_nodes` | 查本机真实节点表：`action:"search"` 找节点，`action:"info"` 看输入/输出/默认值 |
| `comfy_models` | 列本机模型文件（含 `extra_model_paths` 挂的外置目录） |
| `comfy_workflow_read` | 读工作流：revision、节点/连线/控件值 + 紧凑摘要 |
| `comfy_workflow_apply` | 结构化改图：`addNode` / `connect` / `disconnect` / `setWidget` / `setTitle` / `setMode` / `move` / `remove` / `duplicate` / `layout` / `highlight` |
| `comfy_run` | 提交执行并等结果；`overrides` 可在不改文件的前提下临时换提示词/种子 |
| `comfy_templates` | 模板：`list` / `create` / `import` / `save` |

改图前先 `comfy_workflow_read` 拿 `revision`，改的时候带上它 —— 期间文件被别人改过就会被拒绝。

`setMode` 的 mode：`0` 正常、`2` 静音、`4` 旁路。旁路按 ComfyUI 前端的规则做直通（同槽位 → 同类型 → 可兼容类型）；实在没有可直通的输入时，这条连线会被断开，并在 `comfy_run` 的结果里说明是哪个输入断了 —— 而不是把 ComfyUI 的 `KeyError` 原样丢回来。

## 配置

在 profile 的 `cordis.patch.yml` 里给这一行加 `config`（不写就用默认值）：

```yaml
- id: comfyui-canvas
  name: 'dsh-comfyui-canvas'
  config:
    comfyUrl: 'http://127.0.0.1:8188'
    requestTimeoutMs: 20000
    runTimeoutMs: 900000
    workflowDir: '.comfyui/workflows'
    outputDir: '.comfyui/runs'
    templateDir: '.comfyui/templates'
```

| 键 | 默认 | 说明 |
|---|---|---|
| `comfyUrl` | `http://127.0.0.1:8188` | ComfyUI 服务地址 |
| `requestTimeoutMs` | `20000` | 单次 REST 请求超时 |
| `runTimeoutMs` | `900000` | 一次执行的等待上限（15 分钟） |
| `workflowDir` | `.comfyui/workflows` | `comfy_templates create` 默认落点 |
| `outputDir` | `.comfyui/runs` | 每次执行的产出目录 |
| `templateDir` | `.comfyui/templates` | 你自己 `comfy_templates save` 存的模板 |

## 文件与产物

| 路径（相对工作区） | 内容 |
|---|---|
| 任意 `*.comfy.json` | 工作流本体，ComfyUI 网页也能直接打开；只在真正改图时才会被写 |
| `.comfyui/runs/<runId>/` | 每次执行的产出（图/视频）+ `run.json`（工作流路径、耗时、文件清单） |
| `.comfyui/workflows/` | `comfy_templates create` 默认的落点 |
| `.comfyui/templates/` | 你自己 `comfy_templates save` 存的模板 |

## 导入已有工作流

已有的 ComfyUI 工作流（网页里存的 UI 格式，或 API 格式）都能导入：

```text
comfy_templates  action: "import", from: "path/to/existing-workflow.json", path: "work/imported.comfy.json"
```

## 边界

- **ComfyUI 得自己启动**：插件不会替你拉起服务。
- **只连 `127.0.0.1`**，不下载模型、不联网，不需要 API Key。
- 面板的进度条靠 ComfyUI 的 websocket 推送，拿不到就退化成「排队/执行中」，不影响结果。
- 工作流的执行语义完全由 ComfyUI 决定（节点缺失、类型不兼容都会原样报回来）；插件不替它兜底，也不会静默改用别的模型。

## 开发

零依赖、纯 ESM，不需要构建步骤。

```text
node --check index.js        # 语法检查（client.js / lib/*.js 同理）
```

目录：

| 路径 | 内容 |
|---|---|
| `index.js` | 宿主入口：注册工具、HTTP 路由、生命周期 |
| `client.js` | 浏览器半边：右侧栏画布（`window.__ModuleLoader__` 协议） |
| `lib/workflow.js` | 工作流读写、op 语言、审核与 summary |
| `lib/canvas-service.js` | 文件层：revision、读、改、跑、模板 |
| `lib/comfy.js` | ComfyUI REST / websocket 客户端 |
| `lib/routes.js` | 面板用的 HTTP 路由 |
| `lib/tools.js` / `lib/tool-def.js` | 工具定义与参数校验 |
| `templates/` | 内置起点模板 |

设计说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可

[MIT](LICENSE)。画布与展示方式参考了 [`dsh-drawai`](https://github.com/fourzkw/dsh-drawai)，代码为本仓库独立实现。
