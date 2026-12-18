import { join, basename, extname } from "node:path"
import { Options, Project, pack } from "./model"
import { Plan, patch, json, relative, read } from "./io"
import { isC, compilers, std, managedCMake, generated } from "./inspect"
import { libraries, manifest, list } from "./packages"

const ws = "${workspaceFolder}/",
  prefix = "C++ Pack++ · "
export type Command = { command: string; args: string[]; label: string }
export const call = (
  label: string,
  command: string,
  ...args: string[]
): Command => ({ label: prefix + label, command, args })
function quote(value: string) {
  if (/[\n\r;$]/.test(value)) throw Error("CMake 参数包含特殊字符 " + value)
  return '"' + value.replace(/["\\]/g, "\\$&") + '"'
}
function flags(o: Options) {
  return [
    ...list(o.warnings),
    ...list(o.defines).map((x) => "-D" + x),
    ...list(o.includes).map((x) => "-I" + x),
    ...list(o.flags),
    ...(o.sanitize
      ? ["-fsanitize=" + o.sanitize, "-fno-omit-frame-pointer"]
      : []),
  ]
}
function section(old: string, content: string) {
  const start = "# >>> C/C++ Extension Pack++",
    end = "# <<< C/C++ Extension Pack++"
  const block = content ? start + "\n" + content + "\n" + end : ""
  const i = old.indexOf(start),
    j = old.indexOf(end)
  if (i === -1 && j === -1)
    return block ? old.trimEnd() + "\n\n" + block + "\n" : old
  if (i < 0 || j < i) throw Error("CMake 配置区域不完整，已停止修改")
  return old.slice(0, i) + block + old.slice(j + end.length)
}
function cmakeText(
  p: Project,
  o: Options,
  source: string[],
  entries: string[],
  old: string | null,
) {
  if (p.existing) {
    const target =
      o.linkTarget ||
      o.target ||
      p.targets.find((t) => t.type === "EXECUTABLE")?.name
    const need = o.system.length || o.ports.some((port) => o.links[port])
    if (need && !target) throw Error("已有工程需要指定要链接库的 CMake 目标")
    return section(old!, need ? libraries(o, target!) : "")
  }
  if (old && !generated(old))
    throw Error("CMakeLists.txt 有手动修改，请重新检测以保留原文")
  const body = [
    "cmake_minimum_required(VERSION 3.20)",
    `project(${o.name} LANGUAGES ${source.some(isC) ? "C " : ""}${source.some((f) => !isC(f)) ? "CXX" : ""})`,
    "set(CMAKE_EXPORT_COMPILE_COMMANDS ON)",
  ]
  for (const [lang, version] of [
    ["C", o.c],
    ["CXX", o.cpp],
  ]) {
    body.push(
      `set(CMAKE_${lang}_STANDARD ${version})`,
      `set(CMAKE_${lang}_STANDARD_REQUIRED ON)`,
      `set(CMAKE_${lang}_EXTENSIONS OFF)`,
    )
  }
  const multi = entries.length > 1 && o.type === "Executable"
  const names = new Set()
  for (const entry of multi ? entries : [""]) {
    const name = multi
      ? basename(entry, extname(entry)).replace(/[^\w-]/g, "_")
      : o.name
    if (names.has(name)) throw Error("存在多个同名入口，请改用当前文件模式")
    names.add(name)
    const files = multi
      ? source.filter((s) => !entries.includes(s) || s === entry)
      : source
    body.push(
      "",
      (o.type === "Executable"
        ? "add_executable(" + name
        : "add_library(" + name + " " + o.type.toUpperCase()) +
        "\n  " +
        files.map(quote).join("\n  ") +
        "\n)",
      `target_include_directories(${name} PRIVATE "src" "include")`,
    )
    const args = flags({ ...o, includes: "" })
    if (args.length)
      body.push(
        `target_compile_options(${name} PRIVATE ${args.map(quote).join(" ")})`,
      )
    if (o.includes)
      body.push(
        `target_include_directories(${name} PRIVATE ${list(o.includes).map(quote).join(" ")})`,
      )
    if (o.sanitize)
      body.push(`target_link_options(${name} PRIVATE -fsanitize=${o.sanitize})`)
    if (!o.linkTarget || o.linkTarget === name) body.push(libraries(o, name))
  }
  return managedCMake(body.join("\n").trimEnd() + "\n")
}
export function cmakeVars(p: Project, o: Options) {
  const [cc, cxx] = compilers(o)
  const vars: Record<string, string> = {
    CMAKE_EXPORT_COMPILE_COMMANDS: "ON",
    CMAKE_BUILD_TYPE: o.build,
  }
  if (!p.existing || o.standardOverride) {
    Object.assign(vars, {
      CMAKE_C_COMPILER: cc,
      CMAKE_CXX_COMPILER: cxx,
      CMAKE_C_STANDARD: o.c,
      CMAKE_CXX_STANDARD: o.cpp,
      CMAKE_CXX_STANDARD_REQUIRED: "ON",
      CMAKE_C_STANDARD_REQUIRED: "ON",
    })
  }
  if (o.useVcpkg || o.ports.length)
    vars.CMAKE_TOOLCHAIN_FILE = join(
      o.vcpkg,
      "scripts/buildsystems/vcpkg.cmake",
    )
  return vars
}
export function cmakeArgs(p: Project, o: Options) {
  return [
    "-S",
    ".",
    "-B",
    o.directory,
    "-G",
    o.generator,
    ...Object.entries(cmakeVars(p, o)).map(([k, v]) => "-D" + k + "=" + v),
  ]
}
const profile = {
  Debug: ["-g", "-O0"],
  Release: ["-O3", "-DNDEBUG"],
  RelWithDebInfo: ["-O2", "-g", "-DNDEBUG"],
  MinSizeRel: ["-Os", "-DNDEBUG"],
}
export function direct(p: Project, o: Options, src: string[], active = "") {
  const [cc, cxx] = compilers(o)
  const commands: Command[] = [],
    database = [],
    objs: string[] = []
  const output = active
    ? active.slice(0, -extname(active).length)
    : o.program || "bin/" + o.name
  const outputFolder = output.includes("/")
    ? output.slice(0, output.lastIndexOf("/"))
    : "."
  if (!active)
    commands.push(
      call("准备目录", "mkdir", "-p", "--", o.directory, outputFolder),
    )
  for (const [i, s] of src.entries()) {
    const c = isC(s),
      compiler = c ? cc : cxx,
      obj = o.directory + "/" + i + ".o"
    const args = [
      "-std=" + std(o, c),
      ...profile[o.build as keyof typeof profile],
      "-Isrc",
      "-Iinclude",
      ...flags(o),
    ]
    const input = "./" + relative(s)
    database.push({
      directory: p.root,
      file: s,
      arguments: [compiler, ...args, "-c", input, "-o", obj],
    })
    if (active) {
      if (active === s)
        commands.push(
          call("当前文件", compiler, ...args, input, "-o", "./" + output),
        )
    } else {
      commands.push(
        call("编译 " + s, compiler, ...args, "-c", input, "-o", obj),
      )
      objs.push(obj)
    }
  }
  if (!active)
    commands.push(
      call(
        "链接",
        src.every(isC) ? cc : cxx,
        ...objs,
        ...(o.sanitize ? ["-fsanitize=" + o.sanitize] : []),
        "-o",
        output,
      ),
    )
  return { commands, database, output }
}
function mergeArray(
  old: string | null,
  key: string,
  id: string,
  items: any[],
  version: string,
) {
  const values = json(old)[key] ?? []
  return patch(old, {
    version: json(old).version ?? version,
    [key]: [...values.filter((v: any) => !v[id]?.startsWith(prefix)), ...items],
  })
}
export async function selectDirectory(p: Project, o: Options) {
  if (o.mode !== "CMake" || !(o.useVcpkg || o.ports.length)) return
  const cache = await read(
    join(p.root, relative(o.directory), "CMakeCache.txt"),
  )
  if (!cache) return
  const current = cache.match(
    /^CMAKE_TOOLCHAIN_FILE:(?:FILEPATH|STRING)=(.+)$/m,
  )?.[1]
  const desired = join(o.vcpkg, "scripts/buildsystems/vcpkg.cmake")
  if (current === desired) return
  if (current) throw Error("已有项目使用其他工具链，请先在工程中配置工具链串联")
  const next = o.directory + "-vcpkg"
  const other = await read(join(p.root, next, "CMakeCache.txt"))
  if (other && !other.includes("CMAKE_TOOLCHAIN_FILE:FILEPATH=" + desired))
    throw Error("备用目录已包含其他配置，请指定新的构建目录")
  o.directory = next
}
export function buildEnv(o: Options): Record<string, string> {
  return o.systemBinaries ? { VCPKG_FORCE_SYSTEM_BINARIES: "1" } : {}
}
export async function planFor(p: Project, o: Options) {
  if (!/^[\w-]+$/.test(o.name) || !(/^\d+$/.test(o.c) && /^\d+$/.test(o.cpp)))
    throw Error("请检查工程名和语言标准")
  relative(o.directory)
  if (o.program) relative(o.program)
  const plan = new Plan(p.root)
  let src = p.source,
    entries = p.entries
  if (!src.length && !p.existing && o.mode !== "Make") {
    const c = o.language === "C"
    const file = "src/main." + (c ? "c" : "cpp")
    await plan.put(
      file,
      (s) =>
        s ??
        (o.type === "Executable"
          ? c
            ? '#include <stdio.h>\n\nint main(void) {\n    puts("Hello, C!");\n    return 0;\n}\n'
            : '#include <iostream>\n\nint main() {\n    std::cout << "Hello, C++!\\n";\n    return 0;\n}\n'
          : "int answer(void) { return 42; }\n"),
    )
    src = [file]
    entries = o.type === "Executable" ? src : []
  }
  if (o.mode !== "CMake" && o.system.length)
    throw Error("依赖自动链接需要 CMake 模式")
  const settings: Record<string, any> = {
    "clangd.enable": o.clangd,
    "C_Cpp.intelliSenseEngine": o.clangd ? "disabled" : "default",
    "C_Cpp.default.compileCommands":
      ws +
      (o.mode === "CMake" ? o.directory + "/" : "") +
      "compile_commands.json",
  }
  const commands: Command[] = [],
    launches: any[] = [],
    tasks: any[] = []
  const buildLabel = prefix + "构建"
  function launch(name: string, program: string, task: string) {
    launches.push({
      name: prefix + name,
      type: "cppdbg",
      request: "launch",
      program,
      args: list(o.args),
      cwd: "${workspaceFolder}",
      externalConsole: false,
      MIMode: "gdb",
      miDebuggerPath: "gdb",
      preLaunchTask: task,
      setupCommands: [
        { text: "-enable-pretty-printing", ignoreFailures: true },
      ],
    })
  }
  function task(c: Command, main = false) {
    tasks.push({
      type: "process",
      ...c,
      options: { cwd: "${workspaceFolder}", env: buildEnv(o) },
      problemMatcher: ["$gcc"],
      ...(main ? { group: { kind: "build", isDefault: true } } : {}),
    })
  }
  if (o.mode === "CMake") {
    await plan.put("CMakeLists.txt", (s) => cmakeText(p, o, src, entries, s))
    await manifest(plan, o)
    const vars = cmakeVars(p, o)
    settings["cmake.buildDirectory"] = ws + o.directory
    settings["cmake.configureSettings"] = vars
    settings["cmake.generator"] = o.generator
    if (o.preset)
      await plan.put("CMakePresets.json", (s) => {
        const preset = {
          name: "cpp-plus",
          displayName: "C/C++ Extension Pack++",
          generator: o.generator,
          binaryDir: "${sourceDir}/" + o.directory,
          cacheVariables: vars,
          environment: buildEnv(o),
        }
        const data = json(s)
        const replace = (items: any[] = [], item: any) => [
          ...items.filter((v) => v.name !== "cpp-plus"),
          item,
        ]
        return patch(s, {
          version: Math.max(data.version ?? 2, 2),
          configurePresets: replace(data.configurePresets, preset),
          buildPresets: replace(data.buildPresets, {
            name: "cpp-plus",
            configurePreset: "cpp-plus",
          }),
        })
      })
    commands.push(
      call("配置", "cmake", ...cmakeArgs(p, o)),
      call(
        "生成",
        "cmake",
        "--build",
        o.directory,
        "--parallel",
        ...(o.target ? ["--target", o.target] : []),
      ),
    )
    const targets = p.targets.filter((t) => t.type === "EXECUTABLE")
    const chosen = targets.find((t) => t.name === o.target)
    if (o.program) launch("GDB", ws + o.program, buildLabel)
    else if (chosen || (!o.target && targets.length))
      for (const t of chosen ? [chosen] : targets)
        launch(t.name, ws + t.program, buildLabel)
    else if (!p.existing && o.type === "Executable")
      launch(o.name, ws + o.directory + "/" + o.name, buildLabel)
  } else if (o.mode === "Make") {
    commands.push(call("Make", "make", "-j4"))
    launch("GDB", ws + (o.program || "bin/" + o.name), buildLabel)
  } else {
    if (!src.length) throw Error("请先添加源文件")
    const d = direct(p, o, src)
    await plan.put(
      "compile_commands.json",
      () => JSON.stringify(d.database, null, 2) + "\n",
    )
    if (o.mode === "Active") {
      for (const c of [false, true]) {
        const s = src.find((f) => isC(f) === c)
        if (!s) continue
        const cmd = direct(p, o, src, s).commands[0]
        cmd.label = prefix + (c ? "当前 C" : "当前 C++")
        cmd.args.splice(
          -3,
          3,
          "${file}",
          "-o",
          "${fileDirname}/${fileBasenameNoExtension}",
        )
        task(cmd, !tasks.length)
        launch(
          c ? "当前 C" : "当前 C++",
          "${fileDirname}/${fileBasenameNoExtension}",
          cmd.label,
        )
      }
    } else {
      commands.push(...d.commands)
      launch("GDB", ws + d.output, buildLabel)
    }
  }
  if (commands.length) {
    commands.forEach((c) => task(c))
    tasks.push({
      label: buildLabel,
      dependsOrder: "sequence",
      dependsOn: commands.map((c) => c.label),
      group: { kind: "build", isDefault: true },
      problemMatcher: [],
    })
  }
  await plan.put(".vscode/tasks.json", (s) => {
    if (
      json(s).tasks?.some(
        (v: any) => !v.label?.startsWith(prefix) && v.group?.isDefault,
      )
    )
      for (const t of tasks) if (t.group) t.group.isDefault = false
    return mergeArray(s, "tasks", "label", tasks, "2.0.0")
  })
  await plan.put(".vscode/launch.json", (s) =>
    mergeArray(s, "configurations", "name", launches, "0.2.0"),
  )
  await plan.put(".vscode/settings.json", (s) => {
    const old = json(s)
    const args = (old["clangd.arguments"] ?? []).filter(
      (a: string) =>
        !/^--(compile-commands-dir|clang-tidy|background-index)(=|$)/.test(a),
    )
    settings["clangd.arguments"] = [
      ...args,
      "--background-index",
      ...(o.tidy ? ["--clang-tidy"] : []),
      "--compile-commands-dir=" +
        (o.mode === "CMake" ? join(p.root, o.directory) : p.root),
    ]
    for (const key of ["[c]", "[cpp]"]) {
      settings[key] = {
        ...old[key],
        "editor.formatOnSave": o.format,
        "editor.defaultFormatter": o.format
          ? "xaver.clang-format"
          : o.clangd
            ? "llvm-vs-code-extensions.vscode-clangd"
            : "ms-vscode.cpptools",
      }
    }
    if (o.mode === "CMake") {
      settings["cmake.configureSettings"] = {
        ...old["cmake.configureSettings"],
        ...settings["cmake.configureSettings"],
      }
      if (o.systemBinaries)
        settings["cmake.environment"] = {
          ...old["cmake.environment"],
          ...buildEnv(o),
        }
    }
    return patch(s, settings)
  })
  await plan.put(".vscode/extensions.json", (s) =>
    patch(s, {
      recommendations: [
        ...new Set([...(json(s).recommendations ?? []), ...Object.keys(pack)]),
      ],
    }),
  )
  if (o.extras || o.format)
    await plan.put(
      ".clang-format",
      (s) => s ?? "BasedOnStyle: " + o.style + "\n",
    )
  if (o.extras) {
    await plan.put(
      ".clang-tidy",
      (s) => s ?? "Checks: 'clang-analyzer-*,bugprone-*,performance-*'\n",
    )
    await plan.put(".clangd", (s) => s ?? "Index:\n  Background: Build\n")
    await plan.put(
      ".gitignore",
      (s) =>
        s ??
        "/build/\n/bin/\n/.cache/\n/vcpkg_installed/\n/compile_commands.json\n",
    )
  }
  return plan
}
