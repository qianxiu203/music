# 听屿

部署为 Cloudflare Worker，前端由 Vite 构建，D1 保存账号和个人数据，R2 保存获准使用的音频文件。

## 本地开发

1. 安装依赖：`npm install`
2. 建立 D1 本地库并执行迁移：`npx wrangler d1 migrations apply tingyu --local`
3. 设置仅在本地使用的管理员初始化值：`npx wrangler secret put ADMIN_USERNAME` 和 `npx wrangler secret put ADMIN_PASSWORD`。本地可写入不提交的 `.dev.vars`。
4. 运行 `npm run dev`。登录页选“首次部署？初始化管理员”创建首个管理员。

## Cloudflare 配置

创建 D1 数据库和 R2 bucket，在 `wrangler.jsonc` 配置 D1 的真实 database_id，并添加 R2 binding `MUSIC`。设置 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD` 为 Cloudflare Secrets，执行 `npm run deploy`。

R2 需要包含 `catalog.json`，其内容为数组，项目只会读取 `audio/` 路径下的音频。每项形如 `{"id":"library-track-1","title":"歌曲名","artist":"歌手","album":"专辑","source":"library","key":"audio/library-track-1.mp3","lyrics":"[00:00.00]歌词"}`。音频只从这个由部署者管理的曲库读取。QQ 导入的歌曲信息会保留，曲库中有相同编号或歌名/歌手的音频时可播放。

## 音源行为

搜索只获取元数据。播放使用管理员放入 R2 的获准音频曲库，并支持 Range。此版本不会从 QQ、网易或酷我抓取歌曲音频。