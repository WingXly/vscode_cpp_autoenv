import { aptCommand } from "../packages/commands"
import type { ToolId } from "../tools"

/**
 * Linux install adapter for tools. Definition, detection and display do not
 * depend on these Debian package names; future host adapters can map the same
 * ToolId to their own channel without touching those modules.
 */
export const linuxToolPackages: Partial<Record<ToolId, string>> = {
  gcc: "build-essential",
  "g++": "build-essential",
  clang: "clang",
  "clang++": "clang",
  clangd: "clangd",
  "clang-format": "clang-format",
  "cmake-format": "cmake-format",
  cmake: "cmake",
  make: "make",
  ninja: "ninja-build",
  gdb: "gdb",
  bear: "bear",
  "pkg-config": "pkg-config",
  vcpkg: "vcpkg",
  git: "git",
  curl: "curl",
  zip: "zip",
  unzip: "unzip",
}

export interface ToolInstallAdapter {
  packageFor(id: ToolId): string | undefined
  installCommand(id: ToolId): string[] | undefined
}

const winget: Partial<Record<ToolId, string>> = {
  clang: "LLVM.LLVM",
  "clang++": "LLVM.LLVM",
  "clang-format": "LLVM.LLVM",
  clangd: "LLVM.LLVM",
  cmake: "Kitware.CMake",
  git: "Git.Git",
  ninja: "Ninja-build.Ninja",
}

export const windowsToolInstaller: ToolInstallAdapter = {
  packageFor: (id) => Object.hasOwn(winget, id) ? winget[id] : undefined,
  installCommand(id) {
    const pkg = this.packageFor(id)
    return pkg ? ["winget.exe", "install", "--exact", "--id", pkg] : undefined
  },
}

export const linuxToolInstaller: ToolInstallAdapter = {
  packageFor: (id) =>
    Object.hasOwn(linuxToolPackages, id) ? linuxToolPackages[id] : undefined,
  installCommand: (id) => {
    const pkg = Object.hasOwn(linuxToolPackages, id)
      ? linuxToolPackages[id]
      : undefined
    return pkg ? aptCommand("install", pkg) : undefined
  },
}
