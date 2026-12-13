# 青野写作室 Windows x64 安装版

写作者只需运行 `Qingye-Setup.exe`。如何写第一章、备份和恢复见 [使用说明](Usage-zh.txt)。
本页供构建和验收使用，不是首次启动所需操作。

## 重新构建

在独立、较短的 Windows x64 路径检出源码，例如 `D:\QingyeBuild\source`。
下载物、中间文件、测试和产物分别位于与源码目录同级的 `downloads`、`work`、`test`、`delivery`；
请预留足够空间，不要用真实书库作工作目录。新构建会覆盖同名产物，先备份需要保留的安装包和日志。

构建机需要 64 位 PowerShell 7.2+、系统的 tar.exe、.NET Framework 4.x 64 位 csc.exe、
System.Drawing 和 Windows Shell。可选的浏览器检查需要 Chrome 或 Edge。
无需全局安装 Node、npm、Git、NSIS 或修改系统配置。以下命令在项目根目录运行：

```powershell
pwsh -NoProfile -File .\packaging\windows\build.ps1 -Version 0.1.1.0 -BuildPair
if ($LASTEXITCODE) { throw "构建失败" }
pwsh -NoProfile -File .\packaging\windows\acceptance.ps1 -Recovery -Browser
if ($LASTEXITCODE) { throw "验收失败" }
Get-FileHash ..\delivery\Qingye-Setup.exe -Algorithm SHA256
```

- `-BuildPair` 构建两个**同源**测试版本（0.1.0.2 和指定的较新版），用于可复现测试。
  不等于用旧发布版测试跨版本数据迁移。只生成安装包时省略 `-BuildPair`。
- 如有**原始 0.1.0.2 安装包**，使用以下命令代替 `-BuildPair`。参数只接受 SHA-256 为
  `8370ca495250035346743ff9a3c9ced9a6fcb46eb78dc99c94b15526b6178c43` 的已核对版本：

```powershell
$old = (Resolve-Path ..\work\Qingye-Baseline.exe).Path
pwsh -NoProfile -File .\packaging\windows\build.ps1 -Version 0.1.1.0 -LegacyBaseline $old 2>&1 | Tee-Object ..\delivery\Build.log
if ($LASTEXITCODE) { throw "构建失败" }
pwsh -NoProfile -File .\packaging\windows\acceptance.ps1 -Recovery -Browser
```

已备齐三个官方 ZIP 和 work/npm-cache 时，给构建命令追加 `-Offline`（放在 `2>&1` 前）。
首次联网构建按 [sources.lock.json](sources.lock.json) 下载、校验 ZIP。也可按同一地址手工下载到
同级 downloads。npm 只允许 package-lock.json 中带 SHA-512 的官方 HTTPS 归档，
`npm ci` 禁用依赖安装脚本。分发内容是预编译的服务端、共享模块、Vite 页面、运行依赖、
Windows x64 Node、完整 MinGit 和许可清单，不复制项目的 data、.git、.env、用户设置或 npm 缓存。
请用单独的 pwsh 进程运行脚本，环境变量只在该进程内更改。构建输入和流程可复现，
但编译器及安装器时间戳等因素可能改变文件哈希，不承诺字节级相同。

## 安装和启动

- 安装目录为 `%LOCALAPPDATA%\Programs\QingyeWritingRoom`，仅当前用户；在开始菜单创建快捷方式，
  在 HKCU 登记卸载。数据为独立的 `%LOCALAPPDATA%\QingyeWritingRoom\data`。
  不改全局 PATH，不开机自启，不静默更新，不扫描或自动迁移旧源码版、便携版书稿。
- 启动器使用文件锁阻止运行中换版，重复启动通知同一实例。服务进程用绝对路径调用随附的 Git，
  不继承外部 Node 选项、Git 配置或模型密钥。仅监听 127.0.0.1，默认 47831，冲突时改用空闲端口。
  启动器检查 `QINGYE_READY <port>`、`/api/health` 和随机 HMAC 挑战响应后才打开浏览器。
  退出时关闭标准输入管道，等待后台排空和数据库关闭，不通过 HTTP 暴露关机入口。
- 升级先把新程序放在专用目录 `.qy-update\incoming`，以随机空白临时目录检查内置 Git 和本地服务；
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
验收通过时交付目录写入 `Acceptance.log` 和核对过正文的示例 EPUB。

- 检查端口冲突、重复点击、首位管理员注册、无模型建书、写完及 Git 存档、运行中阻止安装和卸载、
  正常退出、重启、覆盖升级、EPUB 内容、卸载保留数据及重新安装恢复。
- `-Recovery` 额外在实际 NSIS 两次目录重命名之间退出（71），重跑安装程序并在恢复原版本后停下检查（72）；
  模拟登记失败（49），核对应用、卸载程序、快捷方式和书稿文件哈希以及原账号与 Git 存档。
  最后模拟较新版本记录，检查安装器和启动器均拒绝降级。故障注入仅对隔离测试模式生效。
- 运行中卸载的拒绝测试使用 NSIS `_?=` 直接模式读取实际退出码。正常卸载走标准入口。
  `--quit` 的 0 表示停止请求获确认，不代表数据库绝无故障；验收还要检查服务进程退出和数据锁释放。
- 不应将上述结果解释为断网新机、真实 HKCU 与开始菜单写入、交互式向导、可见托盘、
  默认浏览器关联、真实模型服务、物理断电耐久性或已迁移数据库降级验证。
  版本测试证书不能用于生产签名；未签名安装包可能触发 Windows 安全提示。
  正式分发前请完成 [第三方许可及对应源码核查](SOURCES.md)。

[NSIS 命令行](https://nsis.sourceforge.io/Docs/Chapter3.html) ·
[NSIS 脚本](https://nsis.sourceforge.io/Docs/Chapter4.html) ·
[Node 24.24.0](https://nodejs.org/en/blog/release/v24.24.0) ·
[Git for Windows](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2) ·
[NSIS ZIP](https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/nsis-3.13.zip/download) ·
[SmartScreen](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)
