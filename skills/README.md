# 花生创作 skill

给 agent 用的两份创作 skill，帮用户把一条口播视频从「想做点什么」推进到「一份可以交给花生制作的定稿」：

| skill | 做什么 |
|---|---|
| `huasheng-topic` | 和用户讨论选题与切入点：受众、平台、时长、角度，给候选让用户挑，定成一张选题卡 |
| `huasheng-script` | 写口播稿：查资料、写初稿、在对话里给用户看、按意见改、终审，定稿后作为成段口播交给花生 |
| `huasheng-flow-chart` | 给 Flow 作者用：读一个花生 Flow 的提示词和工具，画成流程图存给花生AI 首页的「Flow 工作台」页签 |

方法论改编自 peanutcut-creator 项目中 huasheng-skill-creator 的选题、文稿方法论和五个平台（B 站、抖音、小红书、视频号、百家号）的算法知识。原项目是「为某个账号生成一套专属工作流」的生成器；这里只取方法论内核，做成通用 skill，不含数据抓取、封面生成、账号记忆和内容库。

成片由[花生](https://www.huasheng.cn)完成，通过 hs（花生命令行，带 MCP 服务）调用。skill 用 agent 自己的搜索或网页工具查资料、读文件；只有交给花生那一步需要 hs。

## 目录

每个 skill 一个目录，只含 `SKILL.md` 和它自己的 `references/`，互不引用，可以单独拿走。两个 skill 各带一份相同的 `references/platforms/`，改的时候两份一起改。

## 单独使用

把需要的 skill 目录复制到 agent 的 skills 目录即可，例如：

- Claude Code：`~/.claude/skills/huasheng-topic/`、`~/.claude/skills/huasheng-script/`
- DeepSeek Harness：`~/.dsh/skills/` 或项目下的 `.dsh/skills/`
