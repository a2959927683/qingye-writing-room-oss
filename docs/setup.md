# 安装、启动和常见问题

青野在你的电脑上运行，浏览器是操作界面。下面区分 Windows 安装版和从源码运行两条路径；**只选一条即可**。两者默认使用不同的数据目录。

## Windows 安装版

[下载 Windows x64 安装程序（EXE）](https://github.com/a2959927683/qingye-writing-room-oss/releases/download/v0.1.2%2Bbuild.2/Qingye-Setup-0.1.2.2-x64.exe) · [发布页](https://github.com/a2959927683/qingye-writing-room-oss/releases/tag/v0.1.2%2Bbuild.2) · [SHA-256 校验文件](https://github.com/a2959927683/qingye-writing-room-oss/releases/download/v0.1.2%2Bbuild.2/Qingye-Setup-0.1.2.2-x64.exe.sha256)

- **使用环境**：公开 EXE 面向 Windows x64，使用可用的默认浏览器和 Windows 自带的 .NET Framework 4.x。联网安装、升级和失败回退在隔离的 Windows 11 环境验证过；未验证所有 Windows 版本。
- **安装时联网**：双击安装器，会自动从 GitHub 下载并校验约 50 MiB 的 Git 组件。无需单独安装 Git、Node.js 或 npm。安装、升级和重装时都需要联网；装完后，手写、存档和导出不需要联网下载依赖。
- **下载校验**：安装器未签名，Windows 可能提示未知发布者。先确认文件来自上面的发布页，可在 PowerShell 运行 `Get-FileHash .\Qingye-Setup-0.1.2.2-x64.exe -Algorithm SHA256`，与校验文件中的摘要比较。SHA-256 校验文件是否一致，不能代替发行者签名。不建议关闭系统防护。
- **首次打开**：安装完成选「现在打开青野写作室」。之后从开始菜单搜索「青野写作室」。第一次按提示设置本机管理员账号。
- **真正退出**：先等正文保存和任务结束，再在 Windows 任务栏通知区域右键绿色叶子，选择「退出青野写作室」。关闭浏览器标签页不会退出青野。

### 安装版打不开时

| 看见的情况 | 先做什么 |
| --- | --- |
| 安装中提示下载或校验失败 | 检查是否能访问 GitHub，以及磁盘是否有空间，再重跑同一个安装包。不用手动找第三方 Git 镜像。 |
| 安装成功但浏览器没打开 | 从开始菜单再次打开；如果弹窗给出了本机地址，就用浏览器访问那个地址。安装版通常从 `127.0.0.1:47831` 启动，端口冲突时会改用空闲端口。 |
| 找不到以前源码版或便携版的书 | 先确认是不是打开了另一套数据目录。安装版不会自动导入旧版书稿，也不会扫描个人文件夹。不要把旧书直接复制进安装程序目录。 |
| 退出后准备升级 | 先完整退出，再复制整个数据目录；不要只保存单书 ZIP。见[升级与完整备份](export-and-backup.md)。 |

安装版的数据位置是 `%LOCALAPPDATA%\QingyeWritingRoom\data`。可以在托盘菜单选「打开数据文件夹」。更多 Windows 操作见[随安装版使用说明](../packaging/windows/Usage-zh.txt)；如果你是重新打包安装器的开发者，请看[构建与验收](../packaging/windows/README.md)。

## 从源码运行

准备 **Node.js 24.9.0 或更高版本**、npm 和命令行 Git。安装构建依赖时需要联网。已经使用 Windows EXE 的作者不需要再跑下面的命令。

```sh
git clone https://github.com/a2959927683/qingye-writing-room-oss.git
cd qingye-writing-room-oss
npm ci
npm run build
npm start
```

在浏览器打开 <http://127.0.0.1:5173>，创建本机管理员账号，然后去[写下第一章](getting-started.md)。需要停止源码版时，在运行 `npm start` 的终端按 Ctrl+C，等服务退出后再做备份。

### 源码版配置

源码版读取启动进程的环境变量，不自动加载 `.env`。改完变量后重启生效。

| 变量 | 用处 |
| --- | --- |
| `HOST`、`PORT` | 默认监听 `127.0.0.1:5173`。不需要共享时，保持仅本机访问。 |
| `WRITE_INVITE_CODE` | 设置后首次及后续注册都需要邀请码；建议使用随机值，不要把邀请码提交到仓库。 |
| `WRITE_ALLOW_REGISTRATION` | 设置为 `0` 时，可关闭首位管理员之后的注册。 |
| `WRITE_DATA_DIR` | 源码版默认将数据放在项目下的 `data/`。改成其他目录不会自动迁移数据，请使用独立目录，不要指向发布目录或 Git 元数据。 |

首次注册的用户会成为管理员。**不要把还没有完成初始化的服务暴露到外网。** 模型配置、调用范围和费用见[模型设置](model-setup.md)。

### 本机账号与访问范围

默认从正式构建启动时，首位管理员建好后会关闭后续注册，除非部署者通过注册选项或邀请码另行开启。不同账号默认有各自的书架；换浏览器后看不到书，先确认正在访问原来的本机地址、用的是原来的账号和数据目录。这不等于支持两个人同时编辑同一个项目。

### 源码版打不开时

- 先在终端检查 `node -v`、`npm -v` 和 `git --version`。如果服务提示缺少前端文件，先完成 `npm run build`。
- 检查终端日志给出的监听地址。默认地址是源码版的 `5173`，不等于 Windows 安装版的端口。
- 如需反馈问题，附上系统、版本、使用哪种启动方式、复现步骤和非隐私错误文字。不要附整份书稿、API Key、账号密码或整个数据文件夹。

[回到使用手册](README.md)
