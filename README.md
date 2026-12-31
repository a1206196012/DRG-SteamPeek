# 照妖镜（SteamPeek）— Deep Rock Galactic 玩家 Steam 信息页签

《深岩银河》（Deep Rock Galactic）ModHub 页签小插件：**并排显示每位玩家的「房间内昵称 / Steam 名 / SteamID」**，一眼看穿改名伪装。

> [!NOTE]

> **版本通道说明（2026-12-31）**

> - **稳定正式版（推荐大多数玩家）**：仍为 **v1.1.4**（独立中文字体版），固定下载：https://github.com/a1206196012/DRG-SteamPeek/releases/latest

> - **预发布测试版（Pre-release）**：**v2.0.0-rc.5** 事件驱动性能重写候选版，下载：https://github.com/a1206196012/DRG-SteamPeek/releases/tag/v2.0.0-rc.5

> - 当前仓库 `main` 分支源码对应 **v2.0.0-rc.5**；若你在多 MOD 大房间遇到明显进站卡顿或异常，请退回稳定版 **v1.1.4**（v1.1.4 不使用蓝图 UFunction Hook，无此类底层钩子开销）。



> 比如你朋友开了改名 MOD，房间里叫「河南电信」，在「照妖镜」里会显示：`河南电信（你） | 人潮人海 | 76561198...`。
> 游戏内昵称和 Steam 名不一样的玩家，在这里都会原形毕露。

## ✨ 功能特点

- **独立中文字体，无需汉化包（v1.1.4 新特性）**：自带游戏内置中文字体显示支持，**不安装任何 ModHub 汉化包也能完整显示中文界面与中文玩家昵称**；若你已安装 `ModHub CN` / `ModHub_CN_Core_B2` 汉化包，也完全兼容，无需卸载。
- **纯净三列界面 + 长名自动缩放**：按 `H` 直接进入纯净三列对照表；**名字/昵称超长自动缩小字号完整显示**，不截断、不挤占相邻列、不挡 SteamID；本地玩家暖金高亮置顶。
- **一键跳转个人资料**：`SteamID` 列为淡蓝色链接，左键点击即可在 **Steam 游戏内覆盖层（Shift+Tab）内置浏览器**新开标签页打开该玩家的 Steam 个人资料页（需 Steam 游戏内叠加界面开启，默认开启）。
- **三列对照**：房间内昵称（实时读游戏）/ Steam 名（本地 Steam API + Steam 个人资料页兜底）/ SteamID（17 位完整数字），本地玩家自动标注 `（你）`。
- **全场景可用**：个人空间站、野房空间站、任务洞穴内（含打完任务跨图回野房空间站）按 `H` 打开 ModHub 都能正常跟踪（左列表 `1 照妖镜`）。
- **多人房间适配**：表格最多支持同时显示 12 名玩家。
- **有记性、不打扰**：Steam 名查询结果本地缓存 1 小时并自动存盘，重启游戏不丢；遇到 Steam 限流（HTTP 429）会自动冷却退避，不会刷屏重试或卡游戏。
- **安全稳定**：入口由游戏原生机制（`InitSpacerig` / `InitCave`）加载，JS 只负责界面文本与 UMG 控件显示，**不运行时 spawn Mod 对象、不修改任何游戏数值、纯客户端本地生效**（不需要房主或队友安装）。

## 📸 效果预览

**① 界面效果（长名自适应 + 点击蓝色 SteamID 查资料）**：点击淡蓝色 SteamID 即可在游戏内 Steam 内置浏览器打开个人资料标签页，无需切出桌面。

![照妖镜 v1.1.3 新版效果](screenshots/effect_v113.png)

**② 改名对照效果**：蓝框是游戏内昵称（随时能改），橙框是 Steam 名（照出真身）。图中路人昵称/ID 已打码，灰色条长短对应名字长短——第 2、4 行两边长短不一（改过名），第 3 行两边等长（未改名）。

![效果展示：游戏昵称能改，Steam 名改不了](screenshots/effect.png)

**③ 入口位置**：游戏内按 `H` 打开 ModHub，左侧列表点击 **`1 照妖镜`** 即可进入。

![入口指引](screenshots/entry.png)

## ⚙️ 前置要求（重要！装之前先看）

1. **Windows Steam 版《深岩银河》**。
2. **ModHub**：按 `H` 能打开 Mod 菜单。MintCat 用户可直接在 MintCat 内搜索 `Mod Hub`（mod.io 地址：`https://mod.io/g/drg/m/mod-hub`）启用。
3. **MintCat（v0.5.0 或更新）+ UE4SS / UE4SSL 的 JavaScript 运行时**：
   - 本 MOD 的界面逻辑使用 JavaScript 运行，由 **UE4SSL.JavaScript** 提供环境（不是普通的 UE4SS Lua）。
   - 最省事的办法：打开 **MintCat → 设置 / 框架（Framework）**，启用 **UE4SS（Lite）** 与 **JavaScript 运行时**（MintCat 会自动帮你装好所需文件）。
   - 检查方法：看你的游戏目录 `FSD\Binaries\Win64\ue4ss\mods\` 下有没有 `UE4SSL.JavaScript` 文件夹，有即代表环境已就绪。
4. **无需安装 ModHub 汉化包**：本 MOD 已内置中文字体支持，装不装 `ModHub_CN_Core_B2.pak` 都能正常显示中文（装了也兼容）。

## 📦 下载地址（GitHub Releases）

- **GitHub Releases（最新版 v1.1.4，始终指向最新发布）**：https://github.com/a1206196012/DRG-SteamPeek/releases/latest

- **预发布测试版 v2.0.0-rc.5（Pre-release，性能重写候选测试，非正式稳定版）**：https://github.com/a1206196012/DRG-SteamPeek/releases/tag/v2.0.0-rc.5

## 📥 安装方法

### 方法一：MintCat 一键导入压缩包（推荐）

1. 到本仓库右侧 **Releases** 下载最新版 `DRG-SteamPeek_v1.1.4.zip`（**下载后不要解压**）。
2. 关闭游戏，打开 **MintCat**，在「框架 / Framework」设置中确认已启用 **UE4SS** 和 **JavaScript 运行时**。
3. 在 MintCat 的 MOD 列表点 **添加 MOD → 本地 / Local**，直接把 `DRG-SteamPeek_v1.1.4.zip` 选中导入（MintCat 会自动处理里面的 `pak/` 和 `js/`）。
4. 勾选启用它（确保它和 `Mod Hub` 处于同一个启用的配置档 / Profile 中），点击 **保存更改 / 应用更改**。
5. 建议从 **MintCat 启动游戏**（首次开启 UE4SS 框架时尤其如此）。进入游戏按 `H` → 左侧点击 **`1 照妖镜`**。

> **从旧版（v1.1.0 / v1.1.3 等）升级**：先关闭游戏，在 MintCat 中把旧版本取消勾选或移除，只启用本 `v1.1.4`，点「保存更改」后重启游戏（pak 与旧版一致，无需重打）。切勿同时启用两个版本。
> **已知小现象**：为了防 ModHub 吞掉纯中文菜单名，菜单名带前缀 `1`；刚打开菜单时按钮可能先闪一下英文 `1 Steam Info` 再自动变为 `1 照妖镜`，属正常切换，不影响使用。

### 方法二：手动安装（备用）

如果上面的导入方式在你的 MintCat 版本上表现不一致，用这个方法最稳：

1. 解压 `DRG-SteamPeek_v1.1.4.zip`，里面有 `pak` 和 `js` 两个文件夹。
2. **安装 pak**：把 `pak/SteamPeekNameList_P.pak` 放到电脑上一个固定位置（例如 `相关\AI MOD\`），在 MintCat 里添加这个 `.pak` 本地文件、启用，点 **保存更改**。
3. **安装 JS**：打开游戏目录下的 `FSD\Binaries\Win64\ue4ss\mods\`，在里面新建一个文件夹名为 `SteamPeek`，把 zip 里解压出的 **`js` 文件夹整个放进 `SteamPeek` 里**。最终路径必须正好是：
   `...\FSD\Binaries\Win64\ue4ss\mods\SteamPeek\js\main.js`
4. 重启游戏，按 `H` 打开 ModHub。

## 🗑️ 卸载方法

- **MintCat 导入安装的**：在 MintCat 中移除或禁用该 MOD 并点「保存更改」；若 `ue4ss\mods\` 下还残留对应名字的文件夹，手动删掉即可。
- **手动安装的**：在 MintCat 取消勾选 `SteamPeekNameList_P.pak` 并点「保存更改」，再删除 `ue4ss\mods\SteamPeek\` 文件夹，重启游戏。

## ❓ 常见问题（FAQ）

**Q1：左列表名字为什么是 `1 照妖镜` 带个数字 1？**
A：ModHub 的菜单排序会丢掉首字符编码大于 256 的中文开头项。前面加个 ASCII 数字 `1 ` 是为了让菜单项稳定显示在最上面、不被吞掉。刚按 H 打开时按钮可能闪一下英文，1 秒内会自动变中文。

**Q2：刚加入房间的队友 Steam 名显示 `—` 或 `…` 怎么办？**
A：`…` 表示正在联网查；`—` 表示本次请求失败（比如 Steam 网页暂时抽风或限流冷却中），稍等几十秒或重新开关一次页面会自动重试。查到过一次的 Steam 名会优先继续显示缓存。

**Q3：只有我自己的 Steam 名秒出，别人要等一下？**
A：正常。本机 Steam 名直接读你电脑上的 Steam 接口所以秒出；队友的 Steam 名需要联网访问一次他的 Steam 个人资料页查询，查到后缓存 1 小时并写入本地文件（Steam 偶发限流时可能需要多等几十秒重试）。
- 默认缓存路径：`ue4ss\mods\SteamPeek\steam_names.json`（如果通过 MintCat 以其它文件夹名安装，会自动保存在 `ue4ss\mods\steampeek_names.json`）。
- 这些缓存只存在你自己电脑上，不会上传到任何第三方服务器。

## 🛠️ 目录结构

```
pak/SteamPeekNameList_P.pak   # ModHub 入口壳 + 原生 InitSpacerig / InitCave 入口（含页面蓝图）
js/main.js                    # 界面文字覆盖、UMG 三列表构建、SteamID 读取与 Steam 名查询缓存逻辑
```

## 💡 灵感来源与制作说明

- **灵感来源**：做它的当天跟路人打高难，刷虫潮时全队都在用快捷发言，打完了有个队友突然问「怎么房间里五个名字」，把大家整懵了——有人中途改了名字，快捷发言把新旧昵称全留在公屏上，4 个人的房间看着像 5 个人。因为好奇队友的 Steam 原名，就做了这个小页签。
- **制作方式**：本 MOD 由作者提出需求、实机测试并反馈问题，代码由 AI 辅助编写与多轮修复迭代完成。

## 🙏 致谢与声明

- 本 MOD 为玩家自制的**免费、非商业、纯客户端本地**小工具。
- 页签 pak 壳的结构参考/克隆自 ModHub 社区模板 `Aichi's Beer Selector`（mod.io/g/drg/m/aichis-beer-selector）的结构改写，感谢原作者提供思路；所有相关 UE 游戏资产版权归 Ghost Ship Games 所有。
- ModHub 框架版权归其原作者所有；MOD 管理工具感谢 **MintCat**（https://github.com/iris-cat-dev/mintcat）与 **UE4SSL / UE4SSL.JavaScript** 提供运行环境。
- 仅在你自己的客户端显示信息，请勿将查到的玩家信息用于网络暴力、挂人引战或骚扰他人。Rock and Stone! 🍺

> 稳定正式版为 **v1.1.4**；当前 `main` 分支代码为预发布测试版 **v2.0.0-rc.5**（改进与已知风险见对应 Pre-release 说明）。