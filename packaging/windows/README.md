# 青野写作室 Windows x64 联网安装版

写作者在 Windows 11 x64 上双击 `Qingye-Setup-0.1.2-x64.exe` 即可，不用配置 Node、npm 或 Git。
**安装、升级及重装需要访问 GitHub**，每次下载约 53 MB 的本地存档组件。安装后手写、存档和导出无需模型。
安装器未签名。请核对发行页来源和 SHA-256，不要关闭安全防护。如何写第一章、备份和恢复见 [使用说明](Usage-zh.txt)。

产品版本和发布标签为 **v0.1.2**。Windows 文件版本为 **0.1.2.1**，四段构建号用于升级和防降级检查。
以下步骤仅供开发者构建、验收。

## 重新构建

在独立、较短的 Windows x64 路径检出源码，例如 `D:\QingyeBuild\source`。
下载物、中间文件、测试和产物分别位于与源码目录同级的 `downloads`、`work`、`test`、`delivery`；
请预留足够空间，不要用真实书库作工作目录。新构建会覆盖同名产物，先备份需要保留的安装包和日志。

构建机需要 64 位 PowerShell 7.2+、系统的 tar.exe、.NET Framework 4.x 64 位 csc.exe、
System.Drawing 和 Windows Shell。可选的浏览器检查需要 Chrome 或 Edge。
无需全局安装 Node、npm、Git、NSIS 或修改系统配置。以下命令在项目根目录运行：

```powershell
pwsh -NoProfile -File .\packaging\windows\build.ps1 -Version 0.1.2.1 -BuildPair
if ($LASTEXITCODE) { throw "构建失败" }
pwsh -NoProfile -File .\packaging\windows\acceptance.ps1 -FreshOnly -Browser
if ($LASTEXITCODE) { throw "首次安装验收失败" }
pwsh -NoProfile -File .\packaging\windows\acceptance.ps1 -Recovery -Browser
if ($LASTEXITCODE) { throw "验收失败" }
Get-FileHash ..\delivery\Qingye-Setup-0.1.2.1-x64.exe -Algorithm SHA256
```

构建和验收使用四段文件名。验收通过后，只将同一联网 EXE 复制为 `Qingye-Setup-0.1.2-x64.exe`，
核对两份 SHA-256 相同，再用公开文件名生成 `Qingye-Setup-0.1.2-x64.exe.sha256`。不发布测试和日志文件。

- `-BuildPair` 构建两个**同源**测试版本（0.1.0.2 和指定的较新版），用于可复现测试。
  不等于用旧发布版测试跨版本数据迁移。只生成安装包时省略 `-BuildPair`。
- 如有**原始 0.1.0.2 安装包**，使用以下命令代替 `-BuildPair`。参数只接受 SHA-256 为
  `8370ca495250035346743ff9a3c9ced9a6fcb46eb78dc99c94b15526b6178c43` 的已核对版本：

```powershell
$old = (Resolve-Path ..\work\Qingye-Baseline.exe).Path
pwsh -NoProfile -File .\packaging\windows\build.ps1 -Version 0.1.2.1 -LegacyBaseline $old 2>&1 | Tee-Object ..\delivery\Build.log
if ($LASTEXITCODE) { throw "构建失败" }
pwsh -NoProfile -File .\packaging\windows\acceptance.ps1 -FreshOnly -Browser
if ($LASTEXITCODE) { throw "首次安装验收失败" }
pwsh -NoProfile -File .\packaging\windows\acceptance.ps1 -Recovery -Browser
```

使用非默认版号时，两条验收命令也需指定同一 `-Version`。首次构建使用 `Tee-Object` 前先创建 `..\delivery`。
已备齐三个官方 ZIP 和 work/npm-cache 时，给构建命令追加 `-Offline`（放在 `2>&1` 前）。
**该开关只禁止构建机下载，不改变联网安装行为。** 本地测试如需内置 MinGit，可对构建和验收
同时加 `-BundleGit`，生成 `-local.exe`。该变体不是公开分发件；参阅 [来源与许可](SOURCES.md)。
首次联网构建按 [sources.lock.json](sources.lock.json) 下载、校验 ZIP。也可按同一地址手工下载到
同级 downloads。npm 只允许 package-lock.json 中带 SHA-512 的官方 HTTPS 归档，
`npm ci` 禁用依赖安装脚本。分发内容是预编译的服务端、共享模块、Vite 页面、运行依赖、
Windows x64 Node 和许可清单，不复制项目的 data、.git、.env、用户设置或 npm 缓存。
联网渠道把 MinGit 解在安装负载以外，只为生成升级与卸载白名单并核对文件树。
安装包中没有 Git 归档或程序，只有路径清单、锁定来源和安装时的临时下载器。
请用单独的 pwsh 进程运行脚本，环境变量只在该进程内更改。构建输入和流程可复现，
但编译器及安装器时间戳等因素可能改变文件哈希，不承诺字节级相同。

## 联网边界

- `GitDownload.cs` 由安装器放在临时目录中运行，不安装到应用目录。只请求
  [Git for Windows 固定版本](https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip)，
  仅允许一次 HTTPS 跳转到 `release-assets.githubusercontent.com`，使用系统证书校验。
  单次请求超时 30 秒、单次流读取超时 25 秒、整次下载最多 180 秒。没有第三方镜像、
  手动解压、自动改用已有 Git 或全局 PATH 的分支，也不在日志记录跳转参数和代理认证信息。
- 只在内存中接收 52,686,313 字节，按 [锁文件](sources.lock.json) 验证 SHA-256。
  解包仅接受固定目录内普通文件与目录，拒绝越界路径、重复条目、重解析点和覆盖。
  固定归档共 335 项，解压文件 332 个、128,228,921 字节。安装器拿到独占锁、离线恢复
  未完成的旧事务后，才下载到内存并解包到同卷 `.qy-update\incoming\runtime\git`。
  启动预检通过之前不会为本轮升级切换旧程序或使用真实书库。下载失败请检查网络后重新运行安装程序。
- 下载器运行时持有独占 `fetch.lock`，同时校验本次调用标识。若父进程中断，新的安装及卸载操作
  在锁释放前拒绝删除该暂存区。锁释放后只清理带正确归属标记的已知文件；未完成的切换先用同一安装包恢复。
  安装程序不会替用户强制退出正在写作的青野。

## 安装和启动

- 安装目录为 `%LOCALAPPDATA%\Programs\QingyeWritingRoom`，仅当前用户；在开始菜单创建快捷方式，
  在 HKCU 登记卸载。数据为独立的 `%LOCALAPPDATA%\QingyeWritingRoom\data`。
  不改全局 PATH，不开机自启，不静默更新，不扫描或自动迁移旧源码版、便携版书稿。
- 启动器使用文件锁阻止运行中换版，重复启动通知同一实例。服务进程用绝对路径调用本次安装的 Git，
  不继承外部 Node 选项、Git 配置或模型密钥。仅监听 127.0.0.1，默认 47831，冲突时改用空闲端口。
  启动器检查 `QINGYE_READY <port>`、`/api/health` 和随机 HMAC 挑战响应后才打开浏览器。
  退出时关闭标准输入管道，等待后台排空和数据库关闭，不通过 HTTP 暴露关机入口。
- 升级先把新程序放在专用目录 `.qy-update\incoming`，以随机空白临时目录检查该版本的 Git 和本地服务；
  不打开或迁移用户书库。写入恢复记录后，才临时移开旧程序。已有快捷方式保留，
  替换卸载器、登记新版本全部成功后才提交。提交前发生故障会回退程序与入口；
  两次目录切换之间意外中断，可**重跑同一安装器**恢复并继续。恢复记录未处理时不启动新程序。
  清理只允许删除清单内的程序文件，旧版额外文件可能留在安装目录的 .retained-*。
- **这是安装事务恢复，不是数据库回滚。** 提交后不会因启动失败自动切回旧核心。
  新启动器在真实服务启动前，把保守的版本下限写入用户数据目录的同级文件
  `.last-core-version`，卸载也保留。安装器和启动器会阻止降到记录值之下。
  它不是数据库格式探测，也不能约束未实现这一规则的旧版安装器、手工拷贝或源码启动；
  不要用旧程序直接打开新版数据。确需回旧版时应在隔离环境恢复升级前的完整备份。

## 隔离验收

每次测试生成 `test/青野 测试 <随机值>`。测试模式同时要求专用环境变量、
测试目录标记和 `/QYTEST`；静默实装同一个安装器，不写真实开始菜单或系统卸载条目。
快捷方式和数据指向测试目录，登记版本用测试目录中的 INI 模拟。
用安装器生成的实际 .lnk 启动，业务测试通过安装后的 HTTP 服务执行。
`-Browser` 另用独立无头浏览器确认登录界面渲染，不会操作个人浏览器会话。
验收通过后，交付目录写入 `Fresh.log`、`Acceptance.log` 和核对过正文的示例 EPUB。
联网版验收会多次真实访问官方发布地址，并核对每次成功下载的大小和 SHA、实际安装的整个 Git 文件树。
测试使用临时账号，不配置模型，不修改系统网络。

- `-FreshOnly` 不需要旧版。先让同一 EXE 在触网前暂停（73），扫描解出的文件路径与已知密钥模式，
  再用新版本从空白书库完成注册、手写、存档和重启。额外检查占用下载锁时不能清理，释放后卸载不留 Git、
  不删除不在白名单中的文件。扫描不是所有敏感内容绝对不存在的证明。
- 检查端口冲突、重复点击、首位管理员注册、无模型建书、写完及 Git 存档、运行中阻止安装和卸载、
  正常退出、重启、覆盖升级、EPUB 内容、卸载保留数据及重新安装恢复。
- `-Recovery` 联网版先在旧程序上模拟无法解析域名（60）、将真实下载字节改坏以触发校验失败（62）、
  解包过程中断（63）。每次均检查旧入口与数据并重新打开书稿。然后在实际 NSIS 两次目录重命名之间
  退出（71），重跑并在离线恢复原版本后停下检查（72）；
  模拟登记失败（49），核对应用、卸载程序、快捷方式和书稿文件哈希以及原账号与 Git 存档。
  最后模拟较新版本记录，检查安装器和启动器均拒绝降级，以及卸载后拒绝降级不会阻塞合规重装。故障注入仅对隔离测试模式生效。
- 运行中卸载的拒绝测试使用 NSIS `_?=` 直接模式读取实际退出码。正常卸载走标准入口。
  `--quit` 的 0 表示停止请求获确认，不代表数据库绝无故障；验收还要检查服务进程退出和数据锁释放。
- 不应将上述结果解释为断网新机、真实 HKCU 与开始菜单写入、交互式向导、可见托盘、
  默认浏览器关联、真实模型服务、物理断电耐久性或已迁移数据库降级验证。
  版本测试证书不能用于生产签名；未签名安装包可能触发 Windows 安全提示。
  本机结果不代表 Windows 10 兼容性实测。依赖、工具和源码位置见 [第三方来源与许可](SOURCES.md)。

[NSIS 命令行](https://nsis.sourceforge.io/Docs/Chapter3.html) ·
[NSIS 脚本](https://nsis.sourceforge.io/Docs/Chapter4.html) ·
[Node 24.24.0](https://nodejs.org/en/blog/release/v24.24.0) ·
[Git for Windows](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2) ·
[NSIS ZIP](https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/nsis-3.13.zip/download) ·
[SmartScreen](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)
