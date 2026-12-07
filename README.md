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

工作流文件用 `.comfy.json`、`.comfyui.json` 或 `.workflow.json` 结尾（后缀就是「这是个 ComfyUI 工作流」的标记，
面板和工具都靠它认出文件）。在右侧栏打开这类文件，就会用这张画布渲染。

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

## 工具参考（写给智能体）

> 本节写给**在 DSH 里调用这些工具、替用户改 ComfyUI 工作流的智能体**。
> 人类读者看到上面的画布和配置就够了，不必读这一节。

### 调用约定

**参数校验发生在进业务逻辑之前。** 缺 `required`、`enum` 不匹配、类型不对（含数组元素类型）都会直接抛
`invalid arguments: …`。所以传错就是报错，不会被悄悄纠正 —— 看到这个错误照着提示改参数，不要重试同样的值。

**`path` 怎么解析**（除 `comfy_nodes` / `comfy_models` 外的工具都走这套）：

| 情况 | 行为 |
|---|---|
| 传了 `path` | 相对工作区根解析；也接受工作区内绝对路径 |
| 没传 | 用当前会话在右侧栏打开的那个工作流 |
| 都没有 | 报错：`没指定工作流文件，当前会话也还没打开画布` |
| 后缀不是 `.comfy.json` / `.comfyui.json` / `.workflow.json` | 直接拒绝（画布靠后缀认出文件） |

**返回形态：**

| 工具 | 返回 |
|---|---|
| `comfy_status`、`comfy_nodes`、`comfy_models`、`comfy_templates` | 字符串（给人读的文本） |
| `comfy_workflow_read` | 对象：`path` `revision` `summary` `nodes` `links` `errors` `missingTypes` |
| `comfy_workflow_apply` | 对象：`path` `revision` `created` `changed` `removed` `warnings` `summary` |
| `comfy_run` | 对象：`path` `status` `runId` `error` `durationMs` `images` `files` `text` |

**只读会话**：`sandboxPolicy` 判定为只读时，读照常，写（`apply` / `create` / `import` / `save`）会被拒绝，
`comfy_status` 会在输出里注明「当前会话只读」。

### revision 与乐观锁

`revision` 是工作流文件文本的 SHA-1 前 12 位。

- `comfy_workflow_read` 返回它；`comfy_workflow_apply` 用 `revision` 参数带上；
- 带上的值和磁盘上的对不上 → 抛 `工作流已被改动（revision A ≠ B），先读一次再改`，**不会写盘**；
- 不传 `revision` 就不校验（适合「我确定只有我在改」的场景）；
- 跑图、平移缩放、看高亮都**不写工作流文件**，所以 revision 不会因为「跑了一张图」而变化 —— 这一点是刻意设计的，
  否则乐观锁会被跑图本身撞掉。

### 节点引用

同一个节点有三种等价写法：

| 写法 | 例子 |
|---|---|
| 纯数字 id | `4` 或 `"4"` |
| 带井号 | `"#4"` |
| 别名 | `"sampler"`（`addNode` 时用 `as` 给的） |

新节点 id 取 `max(已有节点 id, 已有连线端点) + 1`，连线 id 同样自增。

**别名存在工作流文件的 `extra.dsh_comfy.aliases` 里**，形如 `{"5": "sampler"}`。
同一个别名再给第二个节点时，旧节点的别名会被顶掉；`remove` 会顺带清掉被删节点的别名。
ComfyUI 网页打开这个文件会忽略 `extra`，所以别名不影响在网页里编辑。

### 控件（widget）

**什么算控件**：节点定义里类型为 `STRING` / `INT` / `FLOAT` / `BOOLEAN` 的输入，加上下拉（定义里写成数组的那类）。
`forceInput: true` 的输入**不算控件**，只能连线。其余非标量类型是有 socket 的，也只能连线。

**值的类型转换**（`setWidget` 和 `addNode` 的 `widgets` 都按这个走）：

| 控件类型 | 写入时会被转成 |
|---|---|
| `INT` | `Math.round(Number(v))`；转不动就用默认值 |
| `FLOAT` | `Number(v)`；转不动就用默认值 |
| `BOOLEAN` | `true`、字符串 `"true"`、数字 `1` 算真，其余算假 |
| 下拉 | 原样写；不在选项里时再按字符串试一次 |
| 字符串 | `String(v)`；`null` / `undefined` 写成 `""` |

**一个坑**：带 `control_after_generate` 的控件（典型是 KSampler 的 `seed`）在 `widgets_values` 里**占两位** ——
值本身，加上后面那个 `randomize` / `fixed`。按名字写值时插件会自动跳过这一位；但如果你用 `op.index`，
下标是「控件序号」（第几个控件），不是「数组下标」，不要自己再加偏移。

**两种存储形式**：`widgets_values` 可能是数组（ComfyUI 网页存的），也可能是对象（从 API 格式导入的）。
安装名字定位，两种形式都只改目标控件，不会把别的控件清空。

### op 语言

`comfy_workflow_apply` 的 `ops` 按数组顺序执行，**任何一条抛错整批不写盘**。

#### `addNode`

```json
{ "op": "addNode", "type": "KSampler", "as": "sampler", "x": 100, "y": 200, "title": "采样", "widgets": { "steps": 8, "seed": 1 } }
```

- `type` **必须**在本机 `/object_info` 里，否则抛 `ComfyUI 没有节点类型 "X"` —— 先用 `comfy_nodes action: "info"` 查真名；
- `widgets` 里写了不存在的控件名**不报错**，只进 `warnings`（避免整批失败），那个值会被忽略；
- 没给的控件取节点定义的默认值（下拉取第一项），所以一般不需要把所有控件都写全；
- 不给 `x` / `y` 时自动排布；算出来的位置和已有节点太近会再平移 40px；
- `as` 给别名，之后可以直接用别名引用这个节点。

#### `connect`

```json
{ "op": "connect", "from": "#1", "fromSlot": 0, "to": "sampler", "input": "model" }
```

- `fromSlot` 是源节点的**第几个输出**，默认 `0`；
- `to.input` 写目标**输入名**。目标没有这个 socket 但有同名控件时，会自动把那个控件转成连线输入再接上
  （ComfyUI 允许把控件改成输入）；
- 目标输入上已经有线 → 旧线自动断开；
- 类型不匹配**只警告不拦**：`类型不一致：A 的 X 接到了 B 的 Y（ComfyUI 多半会拒绝执行）`。

#### `disconnect`

```json
{ "op": "disconnect", "to": "#5", "input": "model" }
{ "op": "disconnect", "id": 12 }
```

两种写法二选一：按「目标节点 + 输入名」，或直接给连线 id。按输入名那种写法，如果那个输入上本来
没有连线会报错；按 id 给的话找不到就静默跳过。

#### `setWidget`

```json
{ "op": "setWidget", "id": "#4", "name": "prompt", "value": "a red fox sitting in snow" }
{ "op": "setWidget", "id": "sampler", "index": 2, "value": 12 }
```

按 `name` 或 `index` 定位控件；控件名不存在会报错并列出现有控件名，照提示改。

#### `setTitle` / `setMode`

```json
{ "op": "setTitle", "id": "#5", "title": "采样" }
{ "op": "setMode", "id": "#6", "mode": 4 }
```

`mode`：`0` 正常、`2` 静音、`4` 旁路。旁路时下游连线按 ComfyUI 前端的规则直通
（同槽位 → 同类型 → 可兼容类型）；实在找不到可直通的输入，那条线会被断开，并在 `comfy_run` 的结果里
说明是哪个输入断了 —— 而不是把 ComfyUI 的 `KeyError` 原样丢回来。

#### `move` / `remove` / `duplicate`

```json
{ "op": "move", "ids": ["#1", "#2"], "dx": 40, "dy": 0 }
{ "op": "move", "id": "#1", "x": 0, "y": 0 }
{ "op": "remove", "ids": ["#7"] }
{ "op": "duplicate", "id": "#4", "dx": 60, "dy": 60 }
```

- `move`：给了 `x` / `y` 就是绝对位置，给了 `dx` / `dy` 就是相对位移；
- `remove`：连带删掉这个节点上所有的连线；
- `duplicate`：复制控件值和相对位移，**不复制连线** —— 新节点是断开的，要自己 `connect`。

#### `layout` / `highlight`

```json
{ "op": "layout" }
{ "op": "highlight", "ids": ["#4", "#5"] }
```

`layout` 按拓扑重新排布（不改连线）。`highlight` 只让画布描一圈金边，存进 `extra.dsh_comfy.highlight`；
它不影响执行，适合「跟用户说我把这几个节点改了」的时候用。

### 每个工具的细节

#### `comfy_status`

参数：`path?`

输出：在线/离线、队列（运行中 / 排队）、显存（空闲 / 共 / 显卡名）、当前工作流的 revision 与节点/连线数、
缺失的节点类型、执行前的阻塞原因；没有聚焦画布时列出可用模板。

**任何操作的第一步都该调它** —— 它能立刻把「ComfyUI 没启动」和「工作流本身有问题」区分开。

#### `comfy_nodes`

参数：`action`（必填：`search` | `info`）、`query?`、`type?`、`limit?`（默认 20）

- `search` 按关键词匹配节点名/显示名/类别，返回 `名字 —— 显示名（类别）→ 输出类型`；
- `info` 给一个节点类型，返回它的完整定义：必填/可选输入、默认值、取值范围、下拉可选项（超过 12 项只给数量）、
  输出类型。标 `只能连线` 的输入不能当控件写。

拼工作流之前先查，别凭记忆写节点名和参数。

#### `comfy_models`

参数：`folder?`

不传列出所有模型文件夹（已过滤 `custom_nodes` 等无关目录）；传了列出该文件夹里的文件名。
要写 `unet_name` / `clip_name` / `vae_name` / `lora_name` 时先查这里，**不要猜文件名** ——
写错不会在执行前被拦下，要等 ComfyUI 报 `node_errors`。

#### `comfy_workflow_read`

参数：`path?`

| 字段 | 内容 |
|---|---|
| `path` | 工作区相对路径 |
| `revision` | 文件指纹；文件还不存在时是空串 |
| `summary` | 紧凑摘要，一行一个节点：`#id(别名) 类型「标题」[输出] in: 输入←#源.槽位 控件=值` |
| `nodes` | 节点视图数组 |
| `links` | `[{id, from, fromSlot, to, toSlot, type}]` |
| `errors` | 执行前还缺什么（节点不在表里 / 全被静音旁路 / 没有节点） |
| `missingTypes` | 本机没有的节点类型 |

节点视图字段：`id` `type` `title` `alias` `category` `missing` `mode` `pos` `size`
`inputs[{slot,name,type,linked,widget}]` `outputs[{slot,name,type,linked}]`
`widgets[{name,kind,value,options,min,max,step,multiline}]` `outputNode`。
`options`（下拉可选项）最多返回 400 项。

#### `comfy_workflow_apply`

参数：`ops`（必填）、`path?`、`revision?`

返回：`path` `revision`（写完之后的新值）、`created` `changed` `removed`（节点 id 数组）、`warnings` `summary`。
`changed` 不含新建和被删的节点。

#### `comfy_run`

参数：`path?`、`overrides?`、`wait?`（默认 `true`）

- `overrides` 和 `apply` 是**同一套 op**，只是作用在内存里的副本上、不写文件。所以也能用它临时 `setMode` 旁路、
  改 `prompt`、换 `seed`。注意它每次都在**原始文件**上重放，不会累积；
- `wait: false` 立刻返回 `runId`，进度去画布面板看；
- 默认最多等 `runTimeoutMs`（15 分钟）。

返回：`path` `status`（`queued` / `running` / `done` / `error`）`runId` `error` `durationMs` `images` `files` `text`。
`images` 每项是 `file`（工作区相对路径）、`attachmentId`、`mediaType`、`bytes`、`width`、`height`。

失败时 `status: "error"`，`error` 里是 ComfyUI 的 `node_errors` 原文，照着它改工作流即可。

#### `comfy_templates`

参数：`action`（必填）、`template?`、`path?`、`from?`、`title?`

| action | 必需参数 | 行为 |
|---|---|---|
| `list` | — | 列模板名、标题、来源（内置 / 工作区） |
| `create` | `template` | 从模板新建工作流；`path` 默认 `.comfyui/workflows/<template>.comfy.json`；会按本机实际模型自动适配，并在结果里说明换了什么；目标已存在会拒绝 |
| `import` | `from`（或 `path`） | 导入已有的 ComfyUI 工作流，UI 格式和 API 格式都认 |
| `save` | `path` 或已聚焦的画布 | 把当前工作流存成模板；`template` 给名字（默认取文件名）、`title` 给标题 |

### 常见报错对照

| 报错 | 原因 | 怎么办 |
|---|---|---|
| `invalid arguments: …` | 参数校验没过 | 照提示改参数，别原样重试 |
| `没指定工作流文件，当前会话也还没打开画布` | 没传 `path` 且没有聚焦画布 | 传 `path`，或让用户先在右侧栏打开文件 |
| `工作流文件要用 .comfy.json 结尾` | 后缀不对 | 改名或换路径 |
| `ComfyUI 没在运行：http://…` | 服务没起 | 让用户启动 ComfyUI，别自己拉起 |
| `ComfyUI 没有节点类型 "X"` | 拼错或缺自定义节点 | `comfy_nodes action: "search"` 查真名 |
| `#N Type 没有控件 "x"（可选：…）` | 控件名不对 | 照提示里的可选名改 |
| `工作流已被改动（revision A ≠ B）` | 期间文件被改过 | 重新 `comfy_workflow_read` 拿新 revision |
| `工作流还不能执行：…` | 有悬空输入、缺节点、或全被静音 | 照 `errors` 补 |
| `类型不一致：…（ComfyUI 多半会拒绝执行）` | 只是警告 | 确认这条线该不该连；真跑会报 `node_errors` |
| `执行失败：…` | ComfyUI 报错 | 看 `node_errors`，多是模型文件名不对或参数越界 |

### 推荐的操作序列

**改一个现成工作流**

1. `comfy_workflow_read` → 拿 `revision` 和节点表；
2. `comfy_workflow_apply`（带上 `revision`）；
3. 看返回的 `summary` 确认改对了、`warnings` 里有没有意外；
4. `comfy_run`。

**从零搭一条管线**

1. `comfy_status` 确认服务在；
2. `comfy_models` 抄真实模型文件名；`comfy_nodes action: "info"` 看每个节点的输入名和默认值；
3. `comfy_workflow_apply` 批量 `addNode` + `connect`（一次可以给很多 op，整批原子）；
4. 看 `warnings`：控件名不认识、类型不一致都会在这里说；
5. 需要的话再跑一次 `{ "op": "layout" }` 把画布排整齐；
6. `comfy_run`。

**只换提示词重跑一张**

直接 `comfy_run` 带 `overrides`，不要改文件。临时值不该污染工作流。

**沉淀成模板**

`comfy_templates action:"create"` → 改 → `comfy_templates action:"save"`，下次 `create` 就有了。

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
    defaultZoom: 0.9
    nodeWidth: 300
    typeColors:
      MODEL: '#b07cd6'
      LATENT: '#7cd6a3'
```

| 键 | 默认 | 说明 |
|---|---|---|
| `comfyUrl` | `http://127.0.0.1:8188` | ComfyUI 服务地址 |
| `requestTimeoutMs` | `20000` | 单次 REST 请求超时 |
| `runTimeoutMs` | `900000` | 一次执行的等待上限（15 分钟） |
| `workflowDir` | `.comfyui/workflows` | `comfy_templates create` 默认落点 |
| `outputDir` | `.comfyui/runs` | 每次执行的产出目录 |
| `templateDir` | `.comfyui/templates` | 你自己 `comfy_templates save` 存的模板 |
| `defaultZoom` | `0.9` | 画布初始缩放（`0.2`–`2`）。用户手动调过且保存了视口时以用户为准 |
| `nodeWidth` | `300` | 节点默认宽度（`240`–`420`）。工作流里存了 `size` 的节点仍按存的宽度显示 |
| `typeColors` | 内置色板 | 按数据类型覆盖节点配色，键是类型名（`MODEL` / `LATENT` / `IMAGE` …），只接受 `#rgb` / `#rrggbb` / `#rrggbbaa` |

数值越界会被夹回区间，配错的颜色会被丢掉（不会让面板渲染出非法样式）。这三项由宿主通过
`/comfyui-canvas/api` 的 `status` 下发给面板，改完配置刷新页面即可，不用重启 DSH。

## 给其它插件用（扩展接口）

插件把内部的画布服务注册成 Cordis 服务 **`comfyuiCanvas`**，另一个插件可以直接拿它做二次开发。

```js
export const inject = ['comfyuiCanvas']

export function apply(ctx) {
  const canvas = ctx.get('comfyuiCanvas')

  // 跑完一张图之后做点什么
  const off = canvas.onRun((job) => {
    if (job.status !== 'done') return
    // job.files 是工作区相对路径
  })

  // 工作流文件被写之后
  const offChange = canvas.onChange((info) => {
    // info.relative / info.revision / info.sessionId
  })

  ctx.effect(() => () => {
    off()
    offChange()
  })
}
```

`onRun` / `onChange` 返回退订函数。监听者抛出的异常会被吞掉并记一条 warn —— 一个写坏的订阅者
不会拖垮写盘和轮询本身。

**`onRun` 的载荷**（每次执行进入终态时触发一次，`done` / `error` / `cancelled` 都会发）：

| 字段 | 内容 |
|---|---|
| `id` | 运行 id（也就是 `.comfyui/runs/<id>/` 的目录名） |
| `promptId` | ComfyUI 那边的 `prompt_id` |
| `sessionId` | 发起这次运行的会话 |
| `path` | 工作流文件的工作区相对路径 |
| `status` | `done` / `error` / `cancelled` |
| `error` | 失败原因（`status` 不是 `done` 时） |
| `startedAt` / `finishedAt` / `durationMs` | 时间 |
| `files` | 产出文件的工作区相对路径数组 |
| `images` | 其中图片的子集 |

**`onChange` 的载荷**：`relative`、`absolute`、`revision`、`sessionId`、`reason`。
只由真正写盘的操作触发 —— `comfy_run` 的 `overrides` 不写文件，所以跑图本身不会发这个事件。

除了事件，服务上还挂着画布本身的读写方法，含义和同名工具一致：
`read(sessionId, path)`、`apply(sessionId, path, ops, { expectRevision })`、`create`、`importWorkflow`、
`saveTemplate`、`listTemplates`、`run(sessionId, path, { overrides })`、`runStatus(runId)`、`cancel(runId)`、
`nodeTypes(query, limit)`、`models(folder)`、`focusedPath(sessionId)`、`isWorkflowPath(p)`、`workspaceRoot(sessionId)`。

> 服务名固定为 `comfyuiCanvas`。它由插件的 `apply` 直接注册，所以同一 profile 里存在另一个同名服务时
> 本插件会加载失败 —— 这是刻意的，避免两个插件悄悄抢同一个名字。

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
