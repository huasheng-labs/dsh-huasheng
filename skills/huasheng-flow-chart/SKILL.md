---
name: huasheng-flow-chart
description: 给一个花生 Flow（工作流插件）画流程图，存给花生AI 首页的「Flow 工作台」页签显示：读 Flow 的提示词和工具，理出步骤顺序、用户在哪儿拍板、哪些工具会拦下重来。用户说「画流程图」「看看这个 Flow 是什么流程」，或在「Flow 工作台」页签点「让 agent 画流程图」时使用。
---

# 给 Flow 画流程图

Flow 工作台按一份固定格式的 JSON 画流程图。你读 Flow 的文件，把流程整理成这份 JSON，再用 hs 存下。图是给 Flow 的作者看的：一眼看出 agent 每一步做什么、用户在哪儿拍板、哪些规则是工具硬卡的。

## 1. 读 Flow

用户给了 Flow 目录（绝对路径）。调 hs：

- `hs_read`，`command: "flow inspect"`，`argv: ["--dir", "<Flow 目录>"]`

返回里有：

- `agents`：每个 agent 的提示词正文（`prompt`）。`main_agent` 是主 agent，流程主要写在它的正文里。
- `skills`：skill 的说明和正文。
- `tools_declared`：源码里注册的工具。`card: true` 是会出卡片的工具，`card_only: true` 是只给卡片调的（模型看不到）。这是读源码找的，可能有遗漏。
- `tools_observed`：最近几轮实际调过的工具，按第一次调用的顺序。
- `hooks`、`model`。

提示词里没写清的地方，可以读 Flow 目录里的源码（`src/`）确认工具会在什么情况下拒绝，但不要改任何文件。

## 2. 理出步骤

按主 agent 的提示词，把一次完整制作排成步骤。每一步只选一种 `kind`：

| kind | 什么时候用 |
|---|---|
| `agent` | 模型自己判断或写东西（拆选题、写稿、挑音色） |
| `tool` | 调一个或几个工具完成的动作（配音、录制） |
| `card` | 出一张卡片等用户在卡片上操作 |
| `user` | 等用户在对话里回答 |
| `check` | 工具会检查并拒绝、agent 改了再试的环节（字数、换行、画面审核） |
| `branch` | 按条件走不同的路（全托管 / 走卡片） |
| `end` | 结束：出片、交给用户 |

每一步：

- `id`：英文、数字、`-`、`_`，在图里唯一。
- `label`：中文，15 字以内，说做什么（「确认规划」「写稿」）。
- `detail`：一两句中文，说清这一步的要点。
- `tools`：这一步调的工具名（写短名，比如 `save_news`，不写 `mcp__plugin_…` 前缀）。
- `checks`：工具会拒绝的情况，一条一句（「全稿超过 400 字」「一句话超过 36 字」）。这是作者最想看的，提示词里写的、源码里实际会拦的都写上。
- `next`：下一步，`[{ "to": "<id>", "when": "条件" }]`。只有一个去处时不写 `when`；分支写清条件（「用户说你定」「用户在卡片上确认」）。修改环节可以从结尾连回前面。

10 到 25 步比较合适。不要每个工具一步，按用户能感知的环节分。

## 3. 存下

把 JSON 写进当前工作目录的一个文件（比如 `flow-chart.json`），格式：

```json
{
  "title": "图文短视频",
  "summary": "一两句话说这个 Flow 做什么、一共几次需要用户拍板",
  "steps": [
    { "id": "outline", "label": "拆卡片", "kind": "agent", "detail": "把话题拆成 3–8 张卡片，每张一句口播配一张图", "tools": ["web_image_search"], "next": [{ "to": "plan" }] },
    { "id": "plan", "label": "确认规划", "kind": "card", "tools": ["save_plan"], "next": [{ "to": "voice", "when": "用户在卡片上确认" }] }
  ],
  "notes": ["提示词和工具不一致、或者看不明白的地方写在这里"]
}
```

然后调 hs 存：

- `hs_write`，`command: "flow inspect"`，`argv: ["--dir", "<Flow 目录>", "--save-graph", "<那个文件的绝对路径>"]`

hs 会检查格式（步骤数、`kind`、`next` 指向的步骤存不存在），不对会说哪里错，改了再存。存成功后告诉用户：去花生AI 首页的「Flow 工作台」页签看，图跟着这一版代码；Flow 的文件改了以后，图会标成「旧版」，再让你画一次就行。

## 不要做的

- 不改 Flow 的任何文件，不跑 `flow dev`、`flow pack`、`flow publish`。
- 不编造提示词里没有的步骤。拿不准的写进 `notes`。
