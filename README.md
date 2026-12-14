# douyin-barrage-mini（抖音 / 快手 AI 直播助播导播台 · 跨平台架构版）

桌面版通过 Electron 将导播台和直播间放在同一窗口，FastAPI 后端随应用分发。Docker 与源码运行可继续使用 Playwright/CDP。两种模式共用 Protobuf 弹幕解包、在线大模型与前端 TTS 播放。

## 连接抖音与快手

在导播台粘贴直播间链接或分享文案，确认自动选中的平台后点击「连接/切换」。支持 `live.douyin.com`、`v.douyin.com`、`live.kuaishou.com/u/...` 和 `v.kuaishou.com`。在桌面版的系统设置中分别扫码登录，并填写两个平台的助播昵称，防止 AI 回复自己的发言。

- **单开**（默认）连接新房间时会关闭原房间。切换输入栏的平台可以先编辑地址。
- **双开**可分别连接或断开两个房间。直播间共用讲稿、知识库、语音队列与 AI 冷却时间。AI 公屏回复只发回提问的直播间，手动公屏默认发送给全部已连接的房间。
- 从双开切回单开时优先保留导播台选中的平台。如果只有另一个平台已连接，则保留已连接的平台。

模式保存在 `config.json` 的 `live_mode`（`single` 或 `dual`）。抖音沿用 `live_url` 和 `bot_nickname`，快手使用 `kuaishou_live_url` 和 `kuaishou_bot_nickname`。本地弹幕 WebSocket（默认端口 8888）在每条消息中增加 `platform`（`douyin` 或 `kuaishou`）。关闭「仅监听聊天弹幕」可查看其他互动。快手的关注与进房事件根据系统通知内容识别，游客模式可能无法接收实时弹幕。

## 下载并运行桌面版

从 [GitHub Releases](https://github.com/muli00/douyin-barrage-mini/releases) 选择平台对应的文件。

| 平台 | 下载与打开 |
| --- | --- |
| Windows x64 | 运行 NSIS 安装器 `.exe`，或解压免安装 `.zip` 后双击目录内的 `DouyinBarrageMini.exe`。 |
| macOS Apple Silicon | 下载文件名含 `arm64` 的 `.dmg`，将应用拖到「应用程序」。 |
| macOS Intel | 下载文件名含 `x64` 的 `.dmg`，将应用拖到「应用程序」。 |

Windows 安装版（`.exe`）支持应用内更新。可从托盘选择「检查更新」，也可以等待启动后的自动检查。顶部出现新版本后，点击下载，完成后再点「重启并更新」。Windows 免安装版（`.zip`）会提示新版本并打开对应的下载页面。

先在导播台填入直播间链接并连接，再切换到相应平台的直播间扫码登录。登录保存在应用的独立浏览器会话里，下次启动可以继续使用。内置直播间默认静音，可在顶部切换声音、开启分屏或用系统浏览器打开；如果内置直播间有画面兼容问题，可使用「↗ 外部打开」观看。导播台语音自动启用，关窗会隐藏到托盘并继续播报。托盘菜单的「彻底退出」会同时关闭后端。

应用从 GitHub 下载后的首次放行取决于平台签名及设备策略。若 macOS Gatekeeper 拦截，先尝试打开，再检查「系统设置 → 隐私与安全性」中的「仍要打开」。若 Windows SmartScreen 拦截，在校验下载来自本项目 Release 且设备策略允许后，可选「更多信息 → 仍要运行」。

分屏模式下可以拖动中间的分隔条调整宽度，双击恢复等宽。分隔条获得焦点时，可用左右方向键微调，按 Home 恢复等宽。应用会记住上次设置的比例。

托盘菜单与系统设置中的「打开数据目录」可以查看配置、讲稿、知识库、参考音频以及 `backend.log`。公屏发送失败的排障截图会保存为 `debug_send.png`（抖音）或 `debug_send_kuaishou.png`（快手）。默认位置为 macOS 的 `~/Library/Application Support/DouyinBarrageMini` 或 Windows 的 `%APPDATA%\DouyinBarrageMini`。从旧版迁移时，可退出客户端后把原有 `config.json`、`pitch.txt`、`knowledge.txt`、`voice_refs/` 复制到这里，再启动客户端。内置浏览器可重新扫码登录。

### 从商品链接生成口播稿

1. 在导播台粘贴淘宝、天猫、抖音、1688 或京东商品链接，填写活动价或链接号等补充信息，再点「✨ AI 生成口播稿 & 同步知识库」。商品详情可以读取时，应用会在后台直接提取。
2. 需要登录、安全验证或手动展开商品参数时，应用会切到内置「🛍️ 商品页」。看到商品详情后，点顶部「✅ 读取当前页写稿」，应用会回到导播台，结合补充说明生成口播稿并同步知识库。等待登录或验证期间会保留现有文稿。
3. 也可以先点「🛍️ 在内置商品页打开」，登录后手动展开尺码表或规格参数再写稿。留空链接并点此按钮会打开淘宝登录页。商品页的登录会话独立保存在应用内，下次启动可继续使用。

## 核心特性

1. **可视化导播台中控页 (`http://127.0.0.1:8889`)**：
   - 在线输入网址随时**连接/切换/断开直播间**（免改配置重启）；
   - **一键开始/暂停循环讲品**、**当前朗读句高亮**、点任意一句**「▶ 从此句播」**；
   - 页面直接**喂入商品链接自动抓参数写口播稿**，在线编辑 `pitch.txt` 与 `knowledge.txt` 即时热生效；
   - **实时弹幕与 AI 动作监控流** + 底部**导播手动语音插播 / 公屏发弹幕**。
2. **前端跨平台统一发声**：无需依赖系统专属命令，浏览器或桌面导播台直接播放 TTS 语音，Mac 与 Windows 通用。
3. **界面化设置中心 (`config.json`)**：右上角「⚙️ 系统设置」在线配置大模型 API Key（界面自动脱敏打星号）、冷却时间与违禁词，首次自动继承 `.env`。
4. **跨平台浏览器启动器 (`launch_browser.py`)**：纯 Python 标准库自动识别 **macOS / Windows**，自动唤起本机 Chrome 或系统预装的 Microsoft Edge。

## Docker 快速上手（2 步开播）

### 第 1 步：在本机打开独立助播浏览器窗口（Mac / Windows 通用）
在**终端 1** 运行（弹出独立浏览器窗口，首次扫码登录助播小号后永久保存）：

```bash
cd ~/douyin-barrage-mini
python3 launch_browser.py
# （Mac 上也可继续运行 bash start_mac_chrome.sh）
```

### 第 2 步：启动导播台后端并打开网页
在**终端 2** 运行：

```bash
cd ~/douyin-barrage-mini
docker compose up --build
```

然后在浏览器打开：**http://127.0.0.1:8889**
1. 点击页面右上角橙色按钮 **「🔇 激活声音输出」**；
2. 确认顶部直播间地址后点 **「🔌 连接/切换」**；
3. 点 **「▶️ 开始循环讲品」** 即可开始自动讲品 + 弹幕双通道（语音插播 + 公屏打字）答疑！

## 停止与 7 项全链路自测

```bash
# 停止并清理容器
docker compose down

# 运行 7 项全链路自动化自测
docker compose run --rm douyin python test_verify.py
```

## 桌面源码与发布

- `desktop/` 包含 Electron 外壳、导播台、抖音和快手直播间、商品页视图、系统托盘、直播间 CDP 与构建配置。
- `desktop_backend.py`、`app_paths.py`、`desktop_bridge.py` 提供 PyInstaller 入口和桌面协议。Electron 用每次启动生成的令牌，通过回环 WebSocket 执行房间切换、公屏发送及商品提取 RPC，并回传房间状态、WSS 捕获状态和弹幕二进制帧。
- `requirements-desktop.txt` 是桌面后端依赖。默认用系统分配的回环端口，`/api/health` 和 stdout 的 `DOUYIN_BACKEND_READY` 行会返回实际端口。Docker 保持 `8889`（导播台）和 `8888`（弹幕转发）。
- `packaging/backend.spec`、`scripts/build_backend.py` 分发预编译的 Protobuf 模块和只读模板，首次启动生成独立的可写配置。

在目标系统上用 Python 3.11 和 Node.js 22 构建。Apple Silicon、Intel macOS 和 Windows 各自打包。

```bash
python -m pip install -r requirements-desktop.txt pyinstaller==6.22.3
python -m unittest test_tts_api test_desktop_bridge test_kuaishou
python scripts/build_backend.py --smoke
cd desktop
npm ci
npm start
# macOS Apple Silicon
npm run dist -- --mac dmg --arm64
# macOS Intel
npm run dist -- --mac dmg --x64
# Windows x64
npm run dist:win
```

开发时可以通过 `DOUYIN_DESKTOP_PYTHON` 指定安装了桌面依赖的 Python 解释器，Electron 会直接启动源码后端。

`.github/workflows/release-desktop.yml` 在推送符合语义版本格式的 `v*` tag（如 `v0.1.0`）后自动构建并上传 Releases。手动运行工作流默认只生成 Actions artifacts，在已有的 `v*` tag 上勾选发布选项才创建或更新 Release。默认允许无发布者签名构建；如需签名，可以配置 `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` 和 `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`，macOS 公证另需 `APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`。
