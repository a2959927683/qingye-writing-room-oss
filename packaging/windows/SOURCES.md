# 青野写作室 · 安装版来源与许可说明

应用源码基线（MIT）：https://github.com/a2959927683/qingye-writing-room-oss/tree/931af0cb791bcfdd790346f13d520c1d170fadc6
安装版打包与启动器源码在 packaging/windows，服务端入口在 server/src。此提交为 v0.1.1 应用基线。Windows 联网安装渠道的打包提交请以该 Release 的说明为准。
应用许可见 app/LICENSE.txt。本文件与下列清单均随安装包安装于 app/notices。

- Node.js v24.24.0 x64：仅带 node.exe；许可及内嵌组件说明见 Node-LICENSE.txt。
  https://nodejs.org/en/blog/release/v24.24.0 · https://nodejs.org/dist/v24.24.0/node-v24.24.0.tar.gz
- MinGit 2.56.1.2 x64：公开联网安装包不内置 Git 二进制或 ZIP。安装时由用户电脑直接下载官方归档：
  https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip
  52,686,313 字节，SHA-256 e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28。
  校验后原样解包。许可与组件说明见 app/runtime/git/LICENSE.txt、etc/package-versions.txt、
  usr/share/licenses、ucrt64/share/licenses 和相关 doc 目录。本安装器不修改其程序。
  发布与 SHA-256：https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2
  Git 源码：https://github.com/git-for-windows/git/tree/v2.56.1.windows.2
  MinGit 打包方法：https://github.com/git-for-windows/build-extra
  配套组件按 etc/package-versions.txt 逐包查找：https://github.com/git-for-windows/MSYS2-packages
  https://github.com/git-for-windows/MINGW-packages · https://packages.msys2.org/
- NSIS 3.13 Windows Unicode 引导程序：NSIS-COPYING.txt；使用 zlib 压缩。
  https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/ （含 nsis-3.13-src.tar.bz2）
- sources.lock.json：上列三个官方 ZIP 的固定地址与 SHA-256。
- npm：package-lock.json 记录完整依赖锁；packages.json 记录 Windows 上实际安装的运行、前端与构建
  包及原始归档、校验和、上游和许可来源；npm-licenses.txt 汇总许可与 NOTICE。部分开发工具只在构建时使用。
  若 npm 归档缺少许可文件，注明对应项目原文或同项目同许可的补充文本。proxy-agent-negotiate 1.1.0
  声明 MIT，npm 归档及对应标签的 packages/negotiate 目录均未附单独的 LICENSE。保留作者 Nathan Rajlich
  和同一 proxy-agents 项目中 https-proxy-agent 包的 MIT 文本作为补充，不将它描述为该归档原文件。
  https://github.com/TooTallNate/proxy-agents/tree/b7e5f7ccce1a3ac5b339cc4c587974e8989cbc16/packages/negotiate
- 字体：app/dist/fonts 内保留四份 OFL 说明；直接依赖见 THIRD_PARTY_NOTICES.md。
- 启动器和安装时的临时下载器由 Windows 自带的 .NET Framework C# 编译器在构建机生成，不另行分发 .NET Framework。

构建脚本的 -BundleGit 变体仅供本机离线测试，包含 MinGit，不能与公开联网安装包混用。
若另行再分发内置 MinGit 的版本，须先核实组件许可和精确源包、补丁及重建文件，按适用条款
提供所需材料。上述来源索引不等于完整对应源码或法律审核。
此安装器、启动器及卸载器未进行发行签名，SHA-256 只能校验文件一致，不能证明发行者身份。
