<div align="center">

<img src="icon.svg" width="112" height="112" alt="dsh-auto-rename 图标" />

# dsh-auto-rename

**DeepSeek Harness 的流式 AI 标题建议与手动改名解锁。**
自动命名由 DSH 内置标题提供方负责；本插件补齐它们没有的交互能力。

[![版本](https://img.shields.io/badge/版本-0.4.0-4176e6)](package.json)
[![许可](https://img.shields.io/badge/许可-MIT-4176e6)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-0.4.0--rc.1-6b7280)](#已知边界)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-6b7280)](package.json)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/theflippy978/dsh-auto-rename)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

[English](README.md) · 中文

</div>

---

## 功能

**流式 AI 建议。** 对话页顶部设有「AI 命名」按钮，弹出的对话框在外观上与 DSH 原生
重命名窗口一致，另有三项增补：

| | |
|---|---|
| 流式候选 | 建议逐条到达（NDJSON），每条配 500ms 从左到右的扫描线揭示 |
| 一键填入 | 点选候选即填入输入框；点「重新生成」换一批 |
| 原生交互 | 回车确认、Esc 关闭、输入法组字期间回车不误提交 |

候选由最近三条人类消息生成，复用官方标题执行模块与「会话标题」共用同一个辅助模型槽位。
输出不截断，过长时由界面省略号显示。

**解除手动改名锁定。** 手动重命名后会话会被钉住；此时顶部「AI 命名」按钮后与弹窗齿轮
左边会出现锁图标，点它即调用 `sessionTitle.refresh()`，交由当前内置提供方重新命名。
「允许手动解除锁定」关闭后，锁图标变灰且不可点击，手动标题保持固定。

**内置策略提示。** 弹窗会用官方名称显示当前生效的策略：「会话标题」（仅首条消息）或
「随对话更新的标题」（随对话刷新）。它读取当前激活的提供方，而不是会话历史里的旧标题
事件，所以切换策略后立刻更新。

<details>
<summary><b>为何使用独立弹窗而非扩展原生重命名窗口</b></summary>

原生重命名窗口是宿主内部组件，没有可注入槽位，也无法通过程序唤起。插件渲染独立弹窗，
并逐条沿用原生窗口的 CSS 规则，使两者外观一致。

</details>

## 安装

```sh
dsh plugin add dsh-auto-rename@0.4.0
```

0.x 阶段请显式带版本号：缺省的 `^0.1.0` 会解析回 0.1.0，而它调用的宿主接口已不存在。

本包声明了 `dsh.bundle.patch`，只把 `dsh-auto-rename` 插入 profile 的 bundle 栈，
**不禁用任何内置标题行**。自动命名由 DSH 内置提供方负责：

- 默认启用「会话标题」（仅按首条消息命名）。
- 需要随对话刷新标题时，在插件页启用官方「随对话更新的标题」bundle。若此前在 profile
  patch 里禁用了它，请移除那条覆盖。
- 命名模型与推理等级在「插件 → 会话标题」中设置。

装完重启 DSH。client 半边会热更新，host 半边可能需要重启。

## 设置

打开「AI 命名」弹窗，点标题行里那个齿轮图标（在关闭键左边），或在插件详情页展开折叠卡片。
改动先进草稿，点「保存」才写盘；留空表示用默认值。

| 字段 | 默认 | 说明 |
|---|---|---|
| 允许手动解除锁定 | 开 | 关闭后，手动命名产生的锁图标变灰且不可点击；已锁定的会话保持锁定 |
| 建议条数 | 3 | 每次打开弹窗拉取几条候选（1–5） |
| 输入上限（字节） | 4096 | 每条源消息送进模型前的字节上限（256–1048576），超长按该上限裁剪 |
| 超时（毫秒） | 60000 | 单次生成建议的最长等待时间（1000–600000） |

命名模型与推理等级和内置标题提供方共用，请在「插件 → 会话标题」中设置，不在此处。

## 工作方式

建议取最近三条人类消息（不读助手回复），每条按 `maxInputBytes` 裁剪，通过绑定的辅助模型
槽位调用标题执行模块。请求归属 `dsh-auto-rename`，写入屏蔽 append 的会话视图，因此反复
重新生成不会让会话日志膨胀。

两半边通过四条 HTTP 路由通信，都只接受回环来源，且拒绝 `sec-fetch-site: cross-site`：

| 路由 | 用途 |
|---|---|
| `POST /dsh-auto-rename/suggest` | 以 NDJSON 流式返回 N 条候选标题 |
| `POST /dsh-auto-rename/config` | 回显当前生效配置与激活的内置标题提供方 |
| `POST /dsh-auto-rename/settings` | 经宿主 `settings` 服务写配置，按白名单过滤 |
| `POST /dsh-auto-rename/refresh-title` | 经 `sessionTitle.refresh` 解除手动标题的固定 |

写路由在宿主 `settings` 服务缺席时返回 **503**，而不是谎报保存成功。

## 项目结构

```
lib/config.js    纯逻辑：配置合并、源消息挑选、标题解析。零 import，可独立测试。
lib/index.js     Host 半边 —— HTTP 桥与当前激活提供方判定。
lib/client.js    Client 半边 —— 顶部按钮、重命名弹窗、设置面板、锁图标。
cordis.patch.yml bundle patch：插入本插件行。
locale/          插件管理器要用的展示元数据（标题、描述）。
test/            自检：逻辑、host apply、client 渲染、字典审计、patch。
```

## 开发

```powershell
npm run check
```

八道离线门禁：语法/解析检查、纯逻辑自检、host `apply()` 冒烟、client `apply()` 冒烟
（真渲染顶部入口、弹窗、设置卡片/面板与锁图标）、字典审计、patch 检查。

冒烟测试需要 `@deepseek-ai/schemastery`。本地从已装的 profile 链一份进来：

```powershell
New-Item -ItemType Junction -Path node_modules\@deepseek-ai\schemastery `
  -Target "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@deepseek-ai\schemastery"
```

`test/stubs/` 里有一个对齐 0.4.0 契约的 `dsh-session-title-llm` 替身，用来在 DSH 之外
验证调用接线。

## 已知边界

- **槽位改名会静默失效。** 顶部按钮依赖 `conversation.session.header.actions`。槽位未被
  声明时 `slots.inject` 的回调根本不触发，也不报错 —— 宿主升级若改了槽位名，按钮会无声
  消失。顶部版本徽章记录最后一次验证过的宿主版本。
- **设置不放在宿主设置页。** 面板画在弹窗里与插件详情页，读写走 HTTP 桥。
- **建议不写日志。** 不会往会话日志写 `session/title-llm-request` 事件：那是自动命名的
  一次性审计记录，而建议可无限次重新生成。
- **自动命名归宿主负责。** 本插件不注册 title provider；提示词、模型路由、推理等级与标题
  长度都由内置提供方和辅助模型槽位决定。

## 许可

[MIT](LICENSE)
