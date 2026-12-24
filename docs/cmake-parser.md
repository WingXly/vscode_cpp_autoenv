# CMake 语法解析资源

多文件解析使用随 VSIX 分发的 WASM，不依赖 Python、Emscripten 或用户安装的编译工具。

- 运行时：`web-tree-sitter@0.25.10`（`tree-sitter.wasm`）
- 语法：`@lumis-sh/wasm-cmake@0.26.8` 提供的 `tree-sitter-cmake.wasm`（基于 `uyha/tree-sitter-cmake`，语法版本 0.7.4）
- 版本由 `package.json` 与 `package-lock.json` 锁定；`npm ci` 后执行 `npm run build` 会由 `build.mjs` 将两个 WASM 复制到 `dist/`，VSIX 通过 `.vscodeignore` 显式包含它们。
- 工作区中附带的 `tree-sitter-cmake-master/` 是语法源码参考；当前构建不使用本机编译链。更新语法时：替换依赖版本、运行解析回归样例、核对 `dist/tree-sitter-cmake.wasm`，并更新 `dist/ThirdPartyNotices.txt` 中的许可。
