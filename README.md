![花生 × DeepSeek Harness · 录音棚里的花生与小猫](.github/assets/studio.webp)

<div align="center">

在 **DeepSeek Harness** 里做视频。

**[安装](#安装)** · [试写口播](#试一句话) · [积分](#花钱怎么把关) · [隐私](#数据与隐私) · [帮助](#遇到问题)

</div>

## 安装

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的花生插件通过花生命令行 **hs** 连接花生。hs 要单独安装，支持 macOS（Apple 芯片和 Intel）、Linux x64 和 Windows x64。

1. 安装 hs。已经装过的跳过这一步。

   ```bash
   # macOS / Linux
   curl -fsSL https://raw.githubusercontent.com/huasheng-labs/huasheng-cli/main/install.sh | sh
   ```

   ```powershell
   # Windows PowerShell
   irm https://raw.githubusercontent.com/huasheng-labs/huasheng-cli/main/install.ps1 | iex
   ```

   也可以用 `npm install -g @huasheng-labs/hs`。
2. 在 dsh 左侧栏打开「插件」→「添加插件」，填入 `@huasheng-labs/dsh-huasheng`，点击安装。
3. 重启 dsh，确认左侧栏出现「花生AI」。
4. 在对话里说「登录花生」，由你本人在浏览器里完成授权。也可以在终端运行 `hs auth login`，两边共用登录状态。

<details>
<summary>从终端安装插件</summary>

把 `<你的 profile>` 换成实际名称。安装后按上面的第 3、4 步重启并登录。

```bash
dsh plugin --profile <你的 profile> add @huasheng-labs/dsh-huasheng
```

</details>

<details>
<summary>从旧包 dsh-huasheng 迁移</summary>

插件已改名为 `@huasheng-labs/dsh-huasheng`，旧的 `dsh-huasheng` 包不再更新。先在「插件」里卸载 `dsh-huasheng`，再按上面的步骤装新包。两个不要同时装。会话和项目的对应关系、支付设置、工作区设置都存在本机，换包后照常生效。旧包自带 hs，新包不带：没单独装过 hs 的话，先做上面的第 1 步。

</details>

## 试一句话

```text
给一只戴耳机的小猫写段 30 秒的口播。
它想知道，松鼠会忘记松果藏在哪儿吗？
先给我看稿，别提交给花生，也别花积分。
```

用[花生](https://www.huasheng.cn)制作和修改视频需要账号，可能扣花生米。稿子满意后，再告诉助手哪些内容和文件可以发给花生。有些流程建项目就开始扣费，开工前请看清弹窗里的预估花费或面板里的报价。

## 开始做一条视频

你可以直接在对话里说「用花生做一条 3 分钟的视频，讲讲为什么冬天手机掉电快」。也可以打开左侧栏「花生AI」→「开始做视频」，选一种方式开始。

- **从选题聊起**：还没想好做什么，助手先和你聊选题、角度和时长。
- **我有稿子**：把口播稿贴进来，助手帮你理一遍再交给花生。
- **用我的素材**：用你本地的视频和图片做。

没给成稿时，助手会先写一版初稿贴在对话里给你看，按你的意见改，你满意了才交给花生。你说「直接做」就跳过看稿这一步。

## 在右侧面板里看和确认

花生写好规划书、开始制作或出片时，dsh 会自动打开右侧花生面板。你也可以从右侧栏手动打开。

- 完整的规划书和报价。点「确认」开工，也可以在助手弹出的确认框里批准。
- 制作进度和与花生的对话。
- 成片预览，可以按分镜跳转，也可以导出、下载整片。
- 有的做法会在面板里出确认卡片（比如选图、确认规划书），在面板里点。

输入框上方有一行状态条，告诉你花生现在在做什么、是不是在等你。

## 接着改

成片后在对话里说要改什么，助手会转告花生或直接改。成片后的修改按用量扣花生米（见下一节）。

首页「我的项目」列出你花生账号里的项目，点「继续做」会开一个新会话接着改这个项目。

## 花钱怎么把关

- **开工前先批准价格。** 有规划书和报价时，在面板或弹窗里确认。建好项目就开始扣费的流程，会在创建前弹窗说明每分钟成片的预估花费。
- **免问询支付默认开启，额度为 100 花生米。** 开工后生成 AI 视频、换音色、导入素材等花费在额度内时，助手会直接执行并告知费用。超过额度时会先问你。成片后的修改按项目累计，达到额度也会先问你。只有你能调整开关和额度：在插件的设置里，或「花生AI」首页的「花钱规则」里。
- **把确认交给助手。** 你在对话里说「你替我定」「全程不用问我」，助手就会替你确认开工、点面板上的确认卡片。单笔不超过免问询额度时直接做并告诉你，超过照样问你。说「我自己来确认」就收回。
- **删除和投稿始终由你自己做。** 删除项目、素材，投稿到平台，助手都不会替你做。

免问询额度只在 dsh 插件里生效。花生网页或其他工具里的操作不受它限制。

## 设置

在左侧栏「插件」→ `@huasheng-labs/dsh-huasheng` 的设置里可以改：

- **生效的工作区**：「所有工作区」（默认）或「只在选中的工作区」。没选中的工作区里，助手看不到花生的工具和说明，右侧面板也不显示。
- **免问询支付**：开关和额度，和首页「花钱规则」是同一份设置。
- **左侧栏入口**：显示或关掉「花生AI」首页。首页里可以设默认的创作偏好、画幅和音色，新建视频时带上。
- **花生命令行 hs**：显示插件用的是哪个 hs、什么版本；没装或版本太旧时提示怎么装。插件先找安装脚本装的 `~/.hs/bin/hs`，再找 PATH 上的 `hs`。

## 数据与隐私

- **发给花生的内容**：做视频、改视频时，插件通过 hs 把这次操作需要的内容发给花生，比如口播稿、发给花生的消息、你选的文件或素材链接、项目编号。首页和面板也会通过 hs 读取你的项目、制作进度、余额和账单。登录由 hs 管理，请求用的是你登录的花生账号。
- **来源标记**：发往花生的请求带一个 `client=dsh-huasheng` 标记，供花生统计来自 dsh 插件的请求量。标记里没有用户或设备 ID；登录后的请求本来就关联你的花生账号。
- **存在本机的数据**：会话和项目的对应关系、最近项目列表、支付设置在 `~/.config/dsh-huasheng/`，预览用的媒体缓存在 `~/.cache/dsh-huasheng/media`。花生的登录凭据由 hs 保存在 `~/.hs/credentials.json`。

## 遇到问题

- **面板或首页显示「没找到花生命令行 hs」或「hs 版本太旧」**：按提示装或升级 hs，然后重启 dsh。
- **提示没登录或登录过期**：在对话里跟助手说「登录花生」，或在终端运行 `hs auth login`。
- **面板一直显示「读取中」**：花生的读取接口有频率限制，面板会自动重试；稍等一会儿，或切到别的页面再切回来。

[反馈插件问题](https://github.com/huasheng-labs/dsh-huasheng/issues) · [在其他客户端接入花生](https://github.com/huasheng-labs/huasheng-cli/blob/main/docs/connect.md) · [开发自己的工作流](https://github.com/huasheng-labs/huasheng-flows/blob/main/docs/tutorials/quickstart.md)

## 开发

插件允许从 `0.0.1-rc.1` 起的 DSH `0.x` 版本加载，包括预发布版。升级到新的 `0.x` 版本时，验证「花生AI」首页、右侧面板和 `hs` 工具是否正常；遇到接口变更再调整兼容范围。DSH `1.0` 从首个预发布版起需重新验证后再放行。

在本地开发插件时运行以下命令。

```bash
dsh plugin --profile <profile> add link:<本仓库路径>
npm test
```

开发和调试时，可以在 profile 的 `cordis.patch.yml` 里按 id 覆盖下面这些配置。普通用户不需要改它们，要改的设置都在插件的设置里。

```yaml
- id: dsh-huasheng
  config:
    hsCommand: ''              # 不填依次用 hs 安装脚本装的 ~/.hs/bin/hs、PATH 上的 hs；也可以指向别的 hs，带空格的路径用引号括起来
    hsEnv: {}                  # 传给 hs 的环境变量
    confirmThreshold: 100      # 免问询额度的默认值（花生米），用户在设置或首页改过后以那边为准
    siteUrl: ''                # 面板「在花生中打开」用的花生网页地址
    panelRateLimitWaitS: 5     # 面板读花生数据时最多等几秒
    toolCallTimeoutMs: 120000  # 一次花生工具调用最多等多久
    confirmReadWaitMs: 20000   # 面板确认前读最新状态最多等多久
    cwd: ''                    # hs 的工作目录，默认 dsh 的启动目录
    registerMcp: true          # 设 false 时不自动挂 hs 的 MCP 服务
```

## 许可证

[MIT](LICENSE)
