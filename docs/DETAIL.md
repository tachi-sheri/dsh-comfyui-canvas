# ComfyUI 画布

把**本机** ComfyUI 的工作流搬进 DSH：右侧栏是一张可拖、可连、可改值的画布，agent 用工具改的是同一个 `.comfy.json` 文件。不经过任何外部服务，不需要 API Key。

## 它解决什么

ComfyUI 本身很好用，但工作流是"打开网页、点节点、改参数、排队、看出图"的手工活。这个插件把这条链路接到对话里：

- 你说"把步数调到 12、换个种子再跑一张"，AI 直接改同一个工作流文件并提交执行；
- 它跑出来的图落回工作区，面板里能看，AI 也能接着用这张图；
- 你自己也能在画布上拖节点、连端口、改控件 —— 三条路径（AI、面板、ComfyUI 网页）读写的是同一个文件，不会出现"两套状态"。

## 打开画布

工作流文件用 `.comfy.json` / `.comfyui.json` 结尾（扩展名就是"这是个 ComfyUI 工作流"的标记）。在右侧栏打开这类文件，就会用这张画布渲染。

没有现成文件时，面板上的「打开」里可以从模板新建，或者先让 AI 搭一张：

```
comfy_nodes {action:"search", query:"qwen"}          # 看本机有哪些节点
comfy_models {folder:"diffusion_models"}              # 看本机真实的模型文件名
comfy_workflow_apply {path:"work/demo.comfy.json", ops:[...]}
```

## 工作流是"任意图"，不是某一套管线

插件里没有任何一条写死的管线：

- 节点表和控件默认值来自本机 `/object_info`，所以你装的自定义节点、新模型都会自动出现在可选项里；
- 新建节点、连线、改值都由 `comfy_workflow_apply` 的 op 表达，能搭出任意拓扑；
- 模板只是一份**起点数据**（`templates/*.json` 与工作区 `.comfyui/templates/*.json`），创建时会把模板里本机没有的模型文件名自动换成本机同目录下的候选，并在结果里说明换了什么 —— 所以模板可以跨机器用，也不会把你锁死在某个模型上；
- 已有的 ComfyUI 工作流（网页里存的 UI 格式，或 API 格式）都能导入：`comfy_templates {action:"import", from:"..."}`。

## 面板能做什么

- 平移/缩放，拖动节点，从输出口拖到输入口连线，点连线再按 Delete 断开；
- 改控件值（文本/数字/下拉/勾选），节点右上角的「旁路」把节点切到旁路（执行时跳过它，上游按类型直通），`×` 删除；
- 「+ 节点」从本机 `/object_info` 里搜节点加进画布，落在当前视口中央；
- 「运行」提交给 ComfyUI，进度条走 websocket，产出的缩略图在底部，点开看大图；
- AI 用 `highlight` 指哪几个节点，画布会描一圈金边并提示一次。

**视口（平移/缩放）存在浏览器本地**，不写进工作流文件 —— 否则你每拖一下画布，文件的 revision 就变一次，AI 手上的乐观锁就废了。同理，每次执行的记录写在 `.comfyui/runs/<runId>/run.json`，也不回写工作流。

## agent 工具

| 工具 | 作用 |
|---|---|
| `comfy_status` | ComfyUI 在不在、队列、显存；当前工作流能不能执行、缺哪些节点 |
| `comfy_nodes` | 查本机真实节点表：`action:"search"` 找节点，`action:"info"` 看输入/输出/默认值 |
| `comfy_models` | 列本机模型文件（含 `extra_model_paths` 挂的外置目录） |
| `comfy_workflow_read` | 读工作流：revision、节点/连线/控件值 + 紧凑摘要 |
| `comfy_workflow_apply` | 结构化改图：`addNode` / `connect` / `disconnect` / `setWidget` / `setTitle` / `setMode` / `move` / `remove` / `duplicate` / `layout` / `highlight` |
| `comfy_run` | 提交执行并等结果；`overrides` 可在不改文件的前提下临时换提示词/种子 |
| `comfy_templates` | 模板：`list` / `create` / `import` / `save` |

改图前先 `comfy_workflow_read` 拿 revision，改的时候带上它 —— 期间文件被别人改过就会被拒绝，不会互相覆盖。

`setMode` 的 mode：`0` 正常、`2` 静音、`4` 旁路。旁路按 ComfyUI 前端的规则做直通（同槽位 → 同类型 → 可兼容类型）；实在没有可直通的输入时，这条连线会被断开，并在 `comfy_run` 的结果里说明是哪个输入断了 —— 而不是把 ComfyUI 的 `KeyError` 原样丢回来。

## 文件与产物

| 路径（相对工作区） | 内容 |
|---|---|
| 任意 `*.comfy.json` | 工作流本体，ComfyUI 网页也能直接打开；只在真正改图时才会被写 |
| `.comfyui/runs/<runId>/` | 每次执行的产出（图/视频）+ `run.json`（工作流路径、耗时、文件清单） |
| `.comfyui/workflows/` | `comfy_templates create` 默认的落点 |
| `.comfyui/templates/` | 你自己 `comfy_templates save` 存的模板 |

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
    defaultZoom: 0.9          # 画布初始缩放，0.2–2
    nodeWidth: 300            # 节点默认宽度，240–420
    typeColors:               # 按数据类型覆盖节点配色（只收 #rgb / #rrggbb / #rrggbbaa）
      MODEL: '#b07cd6'
```

`defaultZoom` / `nodeWidth` / `typeColors` 由宿主经 `/comfyui-canvas/api` 的 `status` 下发给面板，
改完刷新页面即可生效；越界的数值会夹回区间，配错的颜色会被丢掉。

## 给其它插件用

画布服务注册成了 Cordis 服务 **`comfyuiCanvas`**，另一个插件 `inject: ['comfyuiCanvas']` 之后就能拿到，
直接调用 `read` / `apply` / `run` 等方法，并用 `onRun`（执行进入终态）和 `onChange`（工作流被写盘）
订阅事件。订阅函数返回退订函数；监听者抛错会被吞掉并记 warn，不会影响写盘和轮询。

完整字段见 [README 的「给其它插件用」](../README.md#给其它插件用扩展接口)。

## 边界

- **ComfyUI 得自己启动**：插件不会替你拉起服务（启动脚本、显存策略、模型目录都该由你掌握）。离线时面板和工具会直接说清楚。
- **只连 `127.0.0.1`**，不下载模型、不联网。
- 面板的进度条靠 ComfyUI 的 websocket 推送，拿不到就退化成"排队/执行中"，不影响结果。
- 工作流的执行语义完全由 ComfyUI 决定（节点缺失、类型不兼容都会原样报回来）；插件不替它兜底，也不会静默改用别的模型。
