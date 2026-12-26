# pi-sakura-cyberdeck

给 [Pi](https://pi.dev) 编码代理做的轻量樱花马卡龙视觉包：粉彩主题、cyberdeck 启动画面、带边框的工具卡片、Starship 风格底栏和 Claude 风格的工作状态行，没有任何运行时依赖。

[English](README.md) · [简体中文](README.zh-CN.md)

**v1.6.0** 已适配 Pi 1.10.0。长回复中的思考摘要解析更快，底栏用量按会话隔离，更新日志支持更多终端快捷键。详见[更新日志](CHANGELOG.md)。

## 快速开始

```bash
pi install npm:pi-sakura-cyberdeck
```

也可以从 Git 安装：`pi install git:github.com/beautifulrem/pi-sakura-cyberdeck`。两种来源 Pi 会当成两个不同的包，只装一个；要换来源，先 `pi remove` 旧的。

然后在 `/settings` 里把主题选成 **sakura-macaron**，重启一次 Pi。

<p align="center">
  <img src="docs/screenshots/session.png" width="640" alt="使用 pi-sakura-cyberdeck 的 Pi 会话：启动画面、带框的提示词、思考摘要、bash 与 edit 工具卡片和樱花底栏">
  <br>
  <sub>由本包渲染的真实 Pi 1.5.2 会话（演示用脚本模型；字体 GohuFont uni14 Nerd Font Mono）。</sub>
</p>

## 包含什么

| 组件 | 作用 |
|------|------|
| **主题** `sakura-macaron` | 深色马卡龙配色（樱花 / 蜜桃 / 花瓣 / 薰衣草 / 天空 / 薄荷 / 珊瑚），含全屏模式的滚动条和搜索配色 |
| **Header** | 樱花到天空渐变的 cyberdeck 启动画面 |
| **Zentui** | 编辑器边框、Starship 风格底栏、樱花渐变的工具卡片和消息边框 |
| **Claude shimmer** | 带马卡龙扫光的工作状态行，显示思考强度、token 数和计时 |
| **Matrix** | Agent 工作时的粉彩数字雨，**默认关闭**，用 `/sakura-matrix on` 开启 |
| **Changelog** | `/sakura-changelog` 更新日志查看器 |

![樱花工作状态行：思考强度、token 和计时，下方是带框编辑器和底栏](docs/screenshots/working.png)

## 亮点

- **底栏**：上下文用量条、token 和费用统计与 Pi 自带底栏一致；显示 git 分支和运行时版本。`/zentui pulse on` 可在工作时让渐变动起来。
- **工具与插件卡片**：工具卡片与插件/系统自定义消息（如 `[lsp-diagnostics]`、`[branch]`、`[compaction]`、`[skill]`）统一套用樱花渐变圆角框与透明内底；工具标题始终写明状态（`RUNNING` / `COMPLETE` / `FAILED`），`edit` 显示 `+N −M` 行数；正文输出保持 Pi 与插件原样，不重新上色。
- **Bash 命令头**：用 `❯` 提示符和 Pi 自带的 Shell 语法高亮，长命令折叠成五行。
- **Thought trail**：把可见的思考过程压缩成树状摘要，每段一行；只影响显示，模型上下文保持完整。模型（常见于 Gemini）把推理写进正文的 `<thinking>…</thinking>` 也会显示为 Thought trail。

## 要求

- Pi **>= 0.87.1**。开发基准为 1.10.0。CI 在 0.87.1 上验证加载，在 1.7.0、1.8.0、1.9.1、开发基准和 1.12.0 上运行完整测试。
- 深色终端背景；推荐真彩色终端
- 默认图标需要 Nerd Font（没有的话设置 `icons.mode: "ascii"`）

**推荐终端字体**：主字体用 [GohuFont uni14 Nerd Font Mono](https://github.com/ryanoasis/nerd-fonts)，回退字体用 [Zpix（最像素）](https://github.com/SolidZORO/zpix-pixel-font) 和 [Unifont](https://unifoundry.com/unifont/)。截图用的就是这套像素字体：Zpix 负责中文和 `✦ ◇ ✻` 这类符号，剩下的字符由 Unifont 兜底。回退字体在终端的字体设置里配置。

## 只加载部分组件

在 `~/.pi/agent/settings.json` 里把包来源写成对象，可以按需过滤。`source` 保持你设置里原来的写法（比如 Git 来源，或者 `npm:pi-sakura-cyberdeck@1.6.0` 这样锁定版本的写法）；改了它就等于装了另一个包，而不是过滤现有的这个。

```jsonc
{
  "packages": [
    {
      "source": "npm:pi-sakura-cyberdeck",
      // 不要启动画面和数字雨
      "extensions": ["extensions/*/index.ts", "!extensions/header/index.ts", "!extensions/matrix/index.ts"]
    }
  ]
}
```

写成 `"extensions": []` 就只保留 `sakura-macaron` 主题。也可以用 `pi config` 交互式开关。

## 本地开发

使用 Node.js **>= 22.19** 和 npm。运行 `npm run dev:setup` 按 `.dev/package-lock.json` 安装开发依赖，
再运行 `npm run verify`、`npm run test:e2e` 和 `npm run pack:check`。根目录只声明 Pi 提供的
peer 依赖，避免本地副本干扰宿主。可用 `PI_VERSION=1.7.0 npm run dev:setup` 临时切换版本，
完成后重新运行 `npm run dev:setup` 即可恢复。只想验证宿主能否加载这些扩展时，
运行 `npm run test:host` 即可。它还会检查命令注册和会话用量统计。

## 更多

配置项、命令列表、与其他扩展的冲突说明、更新方式和完整更新日志，请看[英文 README](README.md) 和 [CHANGELOG.md](CHANGELOG.md)。

## 许可

MIT。Claude shimmer 改自 [pi-claude-shimmer](https://github.com/ouzhenkun/pi-claude-shimmer)（MIT），Zentui 改自 [pi-zentui](https://github.com/lmilojevicc/pi-zentui)（MIT，见 NOTICE）。
