# C/C++ Extension Pack++

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

一款面向 Linux 或 Remote SSH Linux 工作区的 C/C++ 开发环境配置插件。它把 CMake 工程、工具链、第三方依赖、语言服务和配套扩展集中到一个面板中，配置的构建、调试与测试仍交由 CMake Tools 完成。

## 效果预览

![开发面板主页](media/home.png)

![CMake 配置页](media/cmake-config.png)

![包管理器页面](media/pkgmaster.png)

## 功能

- **CMake 工程结构**：识别 target、源文件、头文件目录、链接目标、`find_package` 和 `pkg-config` 声明。
- **双向依赖联动**：包管理器与 CMake 页面都可以添加依赖。在链接目标中输入 `fmt` 即可解析为 `fmt::fmt`，自动补充 `vcpkg.json`、生成 CMake 声明并提示安装状态。
- **项目依赖环境 `.venv_cxx`**：项目根目录下的依赖环境，C 与 C++ 共用，按目标 triplet 隔离。支持 vcpkg、pkg-config 和 APT，支持系统库复用、Boost 组件链接、APT 安装后直接链接，以及 vcpkg 镜像源。
- **依赖清单与链接**：待安装依赖会在应用配置时自动安装；删除最后一个目标链接时会清理相关 CMake 声明，但保留已安装的库。
- **受管与手写工程**：受管 CMakeLists 可直接编辑并保持规范格式；可安全修改的手写工程通过文件末尾的独立依赖区块追加配置，保留原文；复杂工程或无法确定的映射仍采用只读/人工处理。
- **格式化与备份**：未托管的 CMakeLists 可生成受管格式，并在生成前询问是否保留 `CMakeLists.txt.bak`。
- **编译配置**：管理编译器、C/C++ 标准、编译选项和构建环境；支持本机编译、Linux/ELF 交叉编译（目标三元组、sysroot）以及自定义 CMake Toolchain 文件，并提示使用独立构建目录。
- **CMake Tools 协作**：同步 Preset、实际构建目录、编译数据库与调试配置，并验证产物架构和依赖环境。
- **语言服务与校验**：clangd / IntelliSense 切换，clang-format、clang-tidy 配置，编译器与标准探测，以及构建后的 clangd/GDB 验证。
- **预览与回滚**：配置先变更预览，再应用并验证；支持冲突检测与回滚。回滚不包含构建产物、系统软件和已下载的依赖。
- **配套扩展**：15 个推荐扩展不会强制安装，可通过命令面板的“管理配套扩展”查看状态并安装。

## 快速开始

1. 安装插件并打开 Linux 或 Remote SSH Linux 工作区。
2. 点击活动栏 C++ 图标，或执行 `C/C++ Extension Pack++: 打开开发面板`。
3. 在“工程配置”中选择构建方式、编译配置和语言服务。
4. 打开“CMake 工程结构”或“包管理器”管理依赖；修改后先“变更预览”，再“应用并验证”。
5. 已有手写 CMakeLists 会先以只读方式展示；可安全修改的工程可直接管理依赖，复杂工程可按提示生成受管文件。

需要系统权限的 APT 安装会在终端中确认。语言服务切换后如未生效，可重新加载窗口。

## 开发

需要 Node.js 22+ 和 VS Code 1.96+。

```bash
npm ci
npm run build     # tsc + esbuild
npm test          # 单元与集成测试
npm run package   # 生成 VSIX
```

按 F5 以扩展开发模式启动。

## 许可证

本项目基于 [MIT License](LICENSE) 开源，Copyright © 2026 WingXly。
