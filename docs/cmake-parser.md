# CMake 语法解析资源

多文件解析使用随 VSIX 分发的 WASM，不依赖 Python、Emscripten 或用户安装的编译工具。

- 运行时：`web-tree-sitter@0.25.10`（`tree-sitter.wasm`）
- 语法：`@lumis-sh/wasm-cmake@0.26.8` 提供的 `tree-sitter-cmake.wasm`（基于 `uyha/tree-sitter-cmake`，上游版本 **0.7.6**，revision `a3ec2b2144daf7132e7ee824d8cab9610523d10f`）
- 版本由 `package.json` 与 `package-lock.json` 锁定；`npm ci` 后执行 `npm run build` 会由 `build.mjs` 将两个 WASM 复制到 `dist/`，VSIX 通过 `.vscodeignore` 显式包含它们。
- 工作区中附带的 `tree-sitter-cmake-master/` 只是被 `.gitignore` 排除的本地参考源码，不参与构建或分发；构建不依赖本机编译链。上游作者 Uy Ha 的许可全文随仓库保存在 `third_party/tree-sitter-cmake-LICENSE`，并写入 `dist/ThirdPartyNotices.txt`。
- 更新语法时：替换依赖版本、运行解析回归样例、核对 `dist/tree-sitter-cmake.wasm`，并同步更新本文件与第三方许可。
