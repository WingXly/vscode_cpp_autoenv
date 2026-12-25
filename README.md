# C/C++ AutoEnv（vscode-cpp-autoenv）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-1.96%2B-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Remote%20SSH%20Linux-3fa34d)](#环境要求)

**C/C++ AutoEnv** 是面向 Linux 工作区与 Remote SSH 的 VS Code 扩展（后续将会做 Windows 适配）。
作为 **CMake Tools** 之上的配置与可视化层，本插件统一管理依赖和工具链，并提供一套基于 CMake 的可视化配置工具。

## 核心能力

- **统一工程配置**：支持一键启用 Clangd + 禁用 Intellistnse；支持交叉编译。
- **可视化 CMake**：解析并可视化展示 `CMakeLists.txt`（兼容多 CMake 工程）。
- **项目级依赖环境**：在 C/C++ 中拥有接近 Python 的依赖使用体验。

## 快速开始

- 从 Release 下载 `.vsix`，然后将其拖入 VS Code 的扩展页面
- 或者从 VS Code 扩展页搜索「C/C++ AutoEnv」并下载

### 首次使用

- 60 秒体验：打开一个工程 → 安装 vsix → 点“应用并验证” → 配置成功
- 详细使用说明：参见[功能说明](docs/features.md)

## 效果演示

> 更多演示详见 [preview](media/preview/)

![安装依赖演示](media/demo-如何安装依赖.gif)

安装依赖演示

![移除依赖演示](media/demo-如何移除依赖.gif)

移除依赖演示

## 环境要求

- **运行环境**：Linux 工作区，或通过 Remote SSH 连接的 Linux 主机。扩展为 `workspace` 类型，不在本机 Windows/macOS 上执行 Linux 构建。
- **VS Code**：`1.96.0` 或更高版本；工作区必须受信任，不支持虚拟工作区。
- **构建依赖**：使用 CMake 管理时，需要 CMake、Ninja 或 Make、C/C++ 编译器、CMake Tools，以及验证所需的 GDB、clangd 等工具。缺失项可在「检查工具链」中查看和安装。
- **开发与打包**：Node.js 22+。

## 设计边界与注意事项

- **不是新的构建系统**：CMake 工程的实际配置、构建、调试和测试仍由 CMake Tools 完成；Make、直接编译和不管理构建模式也各自沿用对应工具的行为。
- **静态分析是保守的**：tree-sitter 负责保留语法，条件求值只覆盖常用静态子集。无法判断时显示「待确定」并保留依据，不把猜测写成事实；CMake File API 的结果仅在配置有效且与所选入口一致时用于确认已加载目录。
- **入口选择不等于执行**：指定生成 / 测试入口只保存选择，扫描或切换角色不会自动运行不可信的工程脚本。
- **手写文件不会被静默覆盖**：局部修改要求对应文件已获授权、来源唯一且原文版本未变；不支持的结构保持只读。带旧版受管标记但格式或结构已失效的文件，也不会被旧模型直接写回。
- **依赖自动联动有范围**：面向 CMake 工程，并受单文件 / 受管工程和文件授权条件限制；其他构建方式下主要提供依赖搜索和查看。需要彻底移除依赖或系统包时，请使用对应的包管理工具。
- **回滚不等于卸载**：回滚只恢复配置与新建源码，不清理构建目录、产物、系统软件包或已下载依赖。
- **镜像与代理有隐私边界**：第三方 GitHub 加速服务只应用于公开依赖；自定义缓存地址应是不含凭据、查询参数和片段的 HTTPS 根地址。
- **验证依赖真实环境**：编译数据库、clangd、ELF 架构检查和 GDB 符号检查都需要相应工具与构建环境；验证结果请以终端输出和页面提示为准。

## 体验开发版本

需要 Node.js 22+ 与 VS Code 1.96+：

```bash
npm ci
npm run build       # 编译宿主代码与 React Webview，并复制 WASM 解析器
npm test            # 运行单元测试与集成测试
npm run package     # 生成 vscode-cpp-autoenv-<version>.vsix
```

> 开发过程记录详见 [spec](docs/spec.md)。

## 许可证

本项目基于 [MIT License](LICENSE) 开源，Copyright © 2026 WingXly。
