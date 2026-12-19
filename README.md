# C/C++ Extension Pack++

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

面向 Linux 或 Remote SSH Linux 工作区的 C/C++ 开发环境配置插件：集中管理工程结构、依赖、语言服务与配套扩展，把 CMake 的配置、构建、调试和测试交给 CMake Tools。

## 效果预览

![开发面板主页](media/home.png)

![CMake 配置页](media/cmake-config.png)

## 功能

- **CMake 工程结构**：识别并展示 target、源文件、头文件目录、`find_package`、`target_link_libraries`、pkg-config 等声明。
- **可视化与编辑**：未托管的 CMakeLists 只读；带 `# cpp-plus-format: 1` 标记的受管文件可直接在面板中增删源文件、头文件目录和链接目标。
- **格式化与备份**：可将未托管工程按规范格式重建；生成前提示无法保留的写法，可选择保留 `CMakeLists.txt.bak`。复杂或动态语义会明确警告，并阻止文件被视为可安全重写。
- **依赖管理**：支持 vcpkg、pkg-config 和 APT。vcpkg / pkg-config 依赖会同步到 CMakeLists；APT 用于安装系统包。
- **CMake Tools 协作**：由 CMake Tools 负责配置、构建、调试和测试；插件对齐 Preset、实际构建目录与编译数据库，不再维护第二套 CMake 构建任务。
- **语言服务**：clangd / IntelliSense 切换，clang-format、clang-tidy 与 `.clangd` 配置。
- **预览与回滚**：配置先预览再应用，支持冲突检测与回滚。回滚不包含构建产物、系统软件和已下载的依赖。
- **配套扩展**：15 个推荐扩展不会强制安装，可在面板的“扩展”页查看状态并一键安装。

## 快速开始

1. 安装插件并打开 Linux 或 Remote SSH Linux 工作区。
2. 点击活动栏 C++ 图标，或执行 `C/C++ Extension Pack++: 打开开发面板`。
3. 检查或修改工程配置，先“预览变更”，再“应用配置”或“应用并验证”。
4. 已有手写 CMakeLists 会先以只读方式展示；点击“生成格式化 CMakeLists”并确认后，才转为可编辑的受管文件。

需要系统权限的安装会在终端中确认。语言服务切换后可重新加载窗口。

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
