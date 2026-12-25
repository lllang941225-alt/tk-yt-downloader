浪驰下载器 v4.1.0（TK + YouTube 视频下载，免费版，yt-dlp 内核）
========================================

用法一（可视界面，推荐）：
双击 START-GUI.bat 打开窗口，链接贴进框里（一行一条；
TK 分享的整段文字直接粘也行，会自动把链接挑出来）。
点「提取」先解析：列表显示封面、标题、作者、时长、平台，
勾选要下的，点「下载选中」；赶时间也可以点「直接下载」。
主页/播放列表提取会列出条目（最多 50 条），可全选/反选。
下载进度（百分比/速度/剩余时间）在列表和状态栏实时显示。
保存文件夹点「更改保存文件夹」选，设置会自动保存。

用法二（无界面批量）：
1. 把视频链接贴进 links.txt，一行一条。TK、YouTube 都行，
   TK 主页链接、YouTube 播放列表/频道链接也能整批下。
2. 双击 START.bat。
3. 视频下到 E:\VideoDownloaded（可在 config.txt 里改）。

第一次运行会自动从 GitHub 下载引擎（yt-dlp + ffmpeg + deno，
约 150MB），需要能连上 GitHub —— 开着 v2rayN TUN 就行。
之后每次运行直接开下，不用再等。

特点：
- TK 默认无水印原画质；YouTube 最高 1080p mp4（config.txt 可改到 2160）
- 下过的视频自动跳过（archive.txt 记录），批量重跑不重复下
- 文件名：作者 - 标题 [视频ID].mp4

设置（config.txt）：
- output_dir    输出文件夹
- max_height    最高清晰度：720 / 1080 / 1440 / 2160
- proxy         开 TUN 就留空；关 TUN 填 socks5://127.0.0.1:10808
- cookies_browser  下需要登录的视频时填 chrome / edge / firefox，平时留空
- auto_update      启动时自动检查软件更新：1 开 / 0 关

在线更新（软件本身）：
打开软件会自动检查新版本（界面上「自动检查更新」可关），
也可以点「检查更新」手动查。发现新版会问你要不要更新，
更新只换程序文件，你的设置（config.txt）、链接（links.txt）、
已下载记录（archive.txt）和已下载的引擎都保留，不用重新下。
更新源：GitHub 仓库 lllang941225-alt/tk-yt-downloader 的 Releases，
需要能连上 GitHub（开 TUN）；连不上会静默跳过，不影响使用。

更新内核：界面点「更新内核」或双击 UPDATE.bat
（YouTube 改版下不了时先跑这个）。

注意：
- 文件夹放简单英文路径，如 E:\tk-yt-downloader，别放中文路径。
- 批量扒 TK 主页时别太猛，链接分批贴，防限流。
