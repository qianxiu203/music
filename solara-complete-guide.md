# Solara 完整说明文档（交付本地 Codex 使用）

> 用途：基于现有 Solara 项目重新开发音乐播放项目。搜索与播放是两条独立链：搜索走降级链拿歌曲元数据，播放时才用落雪源解析真链。
> 提取时间：2026-12-29。数值取自 `nogd` 分支工作树；超时修复当时未提交，正式搬运以仓库最新 commit 为准。
> 安全：本文不含任何密码/token 值，`PASSWORD` 只写变量名，本地自行设置。

## 1. 项目背景与仓库获取

- 项目：Solara 音乐播放器，Cloudflare Pages + Pages Functions 后端，密码门访问。
- 线上：music.0407123.xyz（Pages 项目 music-solara）；生产分支 `main`，开发/预览分支 `nogd`（已去除 GD 音乐台、接入落雪 allinone）。
- 仓库：`qianxiu203/music-Solara`（fork 自 akudamatata/Solara）。

```powershell
git clone https://github.com/qianxiu203/music-Solara.git
cd music-Solara
git checkout nogd
npm install
```

目录结构：

```
repo/
├── index.html / login.html      前端页面
├── js/  index.js i18n.js mobile.js
├── css/ style.css mobile.css desktop.css
├── functions/                   Cloudflare Pages 后端（核心资产）
│   ├── proxy.ts                 统一接口 /proxy?types=...
│   ├── _middleware.ts           密码门 + i18n
│   ├── palette.ts               封面取色
│   ├── api/ login.ts storage.ts
│   └── lib/                     搜索/取链/验活等模块
├── scripts/embed-lx-source.mjs  落雪源嵌入生成器
├── tests/                       9 个测试文件
└── package.json tsconfig*.json BUILD_NOTES.md
```

## 2. 搜索源配置与降级链


前端统一走后端接口 `/proxy?types=search&name=<关键词>&count=20&pages=1&source=<平台>`，返回统一歌曲形状 `{id, name, artist, album, pic_id, url_id, lyric_id, source}`。

搜索降级链（任一命中即返回）：**i-meto meting → 酷我 r.s → 网易 pc**。GD 音乐台已彻底移除，不要再接。

| 顺序 | 地址 | 说明 |
|---|---|---|
| 主 | `https://api.i-meto.com/meting/api?server=netease&type=search&id=<关键词>` | 返回真实网易歌曲 id（藏在代理 URL 的 `id` 参数里）；无分页，一次约 30 条，本地切片；超时 3500ms |
| 降级 | `https://search.kuwo.cn/r.s` | 酷我官方检索，返回非标准 JSON（单引号/无引号键），需状态机清洗 |
| 末位 | `https://music.163.com/api/search/pc?s=<词>&limit=<n>&offset=<n>&type=1` | 网易官方，目前常被风控墙 `code:-462` 拦，保留待恢复 |

请求头：浏览器 UA（Chrome 126）+ `Referer: https://music.163.com/`（网易系）；酷我只带 UA。其余上游请求默认超时 4000ms。

配套接口（同走 `/proxy`）：

| types | 参数 | 上游 |
|---|---|---|
| `lyric` | `id` | `https://music.163.com/api/song/lyric?id=<id>&lv=1&kv=1&tv=-1`，返回 `{lyric, tlyric}` |
| `pic` | `id` | `https://music.163.com/api/song/detail/?id=[<id>]&ids=[<id>]`，取 `songs[0].al.picUrl`，http 改 https |
| `playlist` | `id` | `https://music.163.com/api/playlist/detail?id=<id>&n=200` |

搜索交互（定版）：**只手动点搜索按钮或回车触发**，打字/组字/停顿不自动搜；最小 2 字，保留去重、AbortController、429 退避。页面下拉选的是搜索平台（网易/酷我/JOOX/B站），落雪不在页面单独显示。

## 3. 播放源（落雪 allinone / 降级 / 验活）

播放真链只在点播放时解析，接口 `/proxy?types=url&id=<id>&source=netease&br=320`（`br` 默认 320）。路径：**落雪 allinone 优先 → 失败降级网易 outer 链（字节验活）**。

落雪源配置：

| 项 | 值 |
|---|---|
| 当前源 | pdone allinone v1.0.0，环境变量 `LX_SOURCE=pdone_allinone`（默认，可不设） |
| 上游 | `https://raw.githubusercontent.com/pdone/lx-music-source/d078706ccc26956d9141044c6e5195ba8e833958/allinone/1.0.0.js`（55,581 字节，SHA-256 `6a967cc7…56cc`） |
| 仓库文件 | `functions/lib/lx-source-pdone-allinone-v1.0.0-20261228.js`，Worker 派生版 `...-solara-worker-v1.js` |
| 嵌入方式 | `npm run embed:lx-source` 生成字符串常量，**ESM 静态打包顶层执行** |
| 硬约束 | Cloudflare workerd 禁 `new Function`/`eval`，源脚本绝不能动态加载，必须静态打包；垫片提供 `lx.request` 与同步 AES-128-ECB |
| 回滚旧源 | `LX_SOURCE=jiaru1_yinyueyuan`（jiaru1/yinyueyuan v1.0.5） |

平台映射（搜索源 → 落雪代号）：`netease→wy`、`kuwo→kw`（已实测）；`qq/tx→tx`、`kugou/kg→kg`、`migu/mg→mg`（待实测）；`joox`、`bilibili` 无落雪平台，取链失败且无网易兜底时返回 502。酷我 rid 必须归一为纯数字（剥 `MUSIC_`/`kw_` 前缀）。

音质映射：`br 128→128k`、`192/320→320k`、`999→flac`，默认 320k；128k 与 320k 同走多后端调度（QQ 320k 易超时，128k 更稳）。

降级与验活：

- outer 兜底链：`https://music.163.com/song/media/outer/url?id=<id>`，仅落雪失败时用。
- 真链必须 **Range 206 + 音频文件头**（MP3/ID3、M4A、FLAC、OGG、WAV 魔数）才放行；只看状态码会放行假活链（历史坑）。
- 音频直链经后端代理时按域名补 Referer：`*.kuwo.cn→https://www.kuwo.cn/`、`*.music.126.net→https://music.163.com/`、`*.bilivideo.com` 等→`https://www.bilibili.com/`、`*.joox.com→https://www.joox.com/`。
- 落雪后端会整批失效/限流；兜底在播时要能区分实际生效路径，不能报成主路径成功。本地能播不等于 Worker 出口能播，播放验收以 Pages 预览为准。


## 4. 本地运行教程

本地跑起来：

```powershell
git clone https://github.com/qianxiu203/music-Solara.git
cd music-Solara
git checkout nogd
npm install
```

根目录建 `.dev.vars`（密码自己定，不写进代码）：

```ini
PASSWORD=<你的访问密码>
LX_SOURCE=pdone_allinone
```

仓库没有 `wrangler.toml`，本地自建最小版（勿提交密钥）：

```toml
name = "music-solara"
pages_build_output_dir = "."
compatibility_date = "2024-12-24"
```

启动：`npx wrangler pages dev`，浏览器打开它给的本地地址，输入 `PASSWORD` 登录。

搜歌播放：

1. 选搜索平台（默认网易），输入至少 2 个字，点搜索按钮或回车（打字不会自动搜）。
2. 点歌曲播放：后端此刻才去落雪源取真链，正常几秒起播；取链失败会自动降级网易 outer 链，仍失败提示稍后重试。
3. 歌词：播放后轻点专辑封面切到歌词，再点歌词区返回封面（移动端同此操作，封面无可见提示）。
4. 换音质：播放设置里选 128/320，320 取不到会自动走多后端调度，实在不行降 128 更稳。

换播放源：改 `.dev.vars` 的 `LX_SOURCE`（回滚旧源填 `jiaru1_yinyueyuan`）后重启；换新源脚本后先跑 `npm run embed:lx-source` 重新嵌入再启动。改完代码跑 `npm test` 和 `npm run typecheck` 确认全绿。

## 5. 硬约束与已知坑

1. **workerd 禁动态执行**：Cloudflare Workers 禁 `new Function`/`eval`，落雪源脚本绝不能运行时动态加载，必须 `npm run embed:lx-source` 静态打包、顶层执行。违反则取链全灭（历史根因）。
2. **验活不能只看状态码**：真链必须 Range 206 + 音频文件头魔数才放行；只看 200 会放行假活链（404/空链）。
3. **派生文件勿手改**：`lx-source-embed.ts` 与 allinone Worker 派生版由 embed 脚本生成；更新源换原始源文件后重跑 embed。
4. **请求级隔离**：落雪源装配不要改回全局单例，防并发串话。
5. **搜索手动触发定版**：只点搜索按钮或回车，打字/组字/停顿不自动搜；最小 2 字，保留去重、AbortController、429 退避。不要改回防抖自动搜。
6. **GD 已移除**：GD 音乐台（music-api.gdstudio.xyz）已彻底切除，不要再接；落雪只有取播放链接功能，不提供搜索/歌词/封面。
7. **降级归因**：落雪后端会整批失效/限流，outer 兜底在播时不能报成落雪成功；验收要能区分实际生效路径。
8. **本地≠线上**：本地 wrangler 能播不等于 Cloudflare Worker 出口能播（上游对出口 IP 限流/超时不同），播放验收以 Pages 预览为准。
9. **平台缺口**：joox/bilibili 无落雪平台，取链失败且无网易兜底返回 502（已确认降级）；qq/kg/mg 待实测，QQ 320k 易超时、128k 更稳；酷我 rid 须归一纯数字。
10. **网易风控**：网易官方搜索常被 `code:-462` 拦，靠 meting 主链；请求头须带浏览器 UA + Referer。
11. **超时账本集中管理**：改超时只改 `lx-playback-policy.ts`（单请求 4s、服务端 26s 硬截止、前端 42s 起播上限等），不要散改各处；加时/加并发前先确认不是出口受限。
12. **密码与密钥**：`PASSWORD` 只放 `.dev.vars`/Pages 环境变量，不写进代码、不提交仓库；`wrangler.toml` 本地自建勿提交密钥。
13. **前端外部 CDN**：index.html 依赖 jQuery/Font Awesome/Google Fonts 三个 CDN，离线或国内访问需换本地。
14. **云收藏需 D1**：`api/storage.ts` 依赖 D1 绑定 `DB`，不要云收藏可删文件、前端改 localStorage。
