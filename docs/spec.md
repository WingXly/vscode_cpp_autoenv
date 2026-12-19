# 需求文档

## 1. 2026/12/18

制作一款VS Code插件，用于为VS Code配置Linux下的C/C++开发环境

1. 使用clangd，禁用intellisense
2. 包含以下插件：C/C++ Extension Pack、Include Autocomplete、CMake、CMake Tools、cmake-format、clangd、Clang-Format、Cpp Reference、Docker、Doxygen Documentation Generator、MakeFile Tools、markdownlint、git graph、Better C++ Syntax、Remote Development
3. 制作一个C/C++的包管理器和自动配置VS Code所需的设置的工具，整理到同一个页面（比如快速指定C/C++标准、生成CMakeLists.txt、生成compile_commands.json（clangd需要这个）、生成.vscode/），可以参考我做的bash脚本。

## 2. 2026/12/18

增加惰性安装依赖机制

- 插件本体独立安装，立即可用。
- 首次打开时自动检测缺失扩展。
- 在扩展管理页面提供一键安装全部缺失扩展。
- 单独显示每个扩展的安装状态，支持失败重试。

## 3. 2026/12/18

让插件与CMake拥有深度的集成

1. 要求插件做到“识别并可视化”一个工程的CMakeLists.txt，而且具备“按要求生成格式化的CMakeLists.txt”的能力。如果CMakeLists.txt不是格式化的，那么生成后询问用户是否保留旧的备份；如果CMakeLists.txt是格式化的，那就可以做到“支持从面板修改已有的 CMakeLists”
2. 用开头的一个注释表明一个CMakeLists.txt是格式化的
3. 插件应能够自动管理c/c++第三方库并将它添加到CMakeLists中
4. 目前CMakeLists可被标记为以下三种状态之一

| 状态 | 判定 | 行为 |
| --- | --- | --- |
| 受管 | 首行有标记，且符合规范格式 | 面板可以直接修改，保存时按规范格式生成或重写 |
| 未托管 | 没有标记 | 只识别、可视化，不直接改文件；从面板修改或添加依赖时，先生成候选内容 |
| 标记失效 | 有标记，但手工修改后已不符合规范结构 | 不静默覆盖，按未托管处理，重新生成前需要确认 |

只有“受管”文件支持从面板直接修改。 未托管的文件即使本身很工整，也仍然只读；用户需要显式点击“生成格式化 CMakeLists”完成接管。开发者删掉标记，就退回到手写模式，语义简单明确。

## 4. 2026/12/19

调整前端展示：

1. 把插件运行命令的输出直接放在VS Code的终端里输出，而不是在页面底部新增一个部分展示
2. 去掉插件主页面中的“扩展”入口，仅允许通过主边栏的“管理配套扩展”按钮进入这个页面
3. 把“CMake工程结构”写成单独的页面，不要放在“工程配置”页面下。当构建方式为CMake时展示这个页面的入口
4. 把“变更预览”、“应用配置”、“应用并验证”这三个按钮放到页面顶部（“重新检测”按钮的右边）
