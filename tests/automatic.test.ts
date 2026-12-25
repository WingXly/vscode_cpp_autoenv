import { test } from "node:test"
import assert from "node:assert/strict"
import { parseCmakeText } from "../src/cmake"
import { bindDependency, editLinks, linkMessages } from "../src/linking"
import { libraryLists } from "../src/catalog"
import { linkBase, withLinkBlock } from "../src/linkBlock"
import { defaults, Project } from "../src/model"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { usageMapping, usageFor } from "../src/packages"
import { currentHost } from "../src/host/environment"
import { previewCmakeModel } from "../src/generate"
import { Plan,json } from "../src/io"
const nativeTriplet = currentHost().defaultTriplet
import { discover } from "../src/inspect"
import { manifest } from "../src/packages"
import { linkedTargets,linkSnippet, removeVcpkgDependency } from "../src/deps"

const source = "project(example CXX)\nadd_executable(app main.cpp)\n"
const sample = (): Project => ({
  root: "/demo",
  source: ["main.cpp"],
  entries: ["main.cpp"],
  existing: true,
  managed: true,
  options: structuredClone(defaults),
  make: false,
  versions: {},
  standards: {},
  folders: [],
  snap: false,
  env: "",
  targets: [],
  dependencies: {
    platforms: [],
    exists: false,
    native: "x64-linux",
    installed: [],
  },
})
const link = (value: string) => ({ value, scope: "PRIVATE" as const })

test("删除最后一个链接同步移出清单，应用前仍显示已安装的库", () => {
  const p = sample()
  const { model, options } = editLinks(
    p,
    p.options,
    parseCmakeText(source),
    "app",
    [link("fmt")],
  )
  assert.deepEqual(options.ports, ["fmt"])
  assert.equal(options.links.fmt, "fmt fmt::fmt")
  assert.deepEqual(model.targets[0].links, [link("fmt::fmt")])
  assert.match(
    linkMessages(p, options, model, model.targets[0].links)[0],
    /自动安装/,
  )
  p.dependencies!.installed.push({
    name: "fmt",
    triplet: "x64-linux",
    version: "11",
  })
  assert.deepEqual(linkMessages(p, options, model, model.targets[0].links), [])
  const removed = editLinks(p, options, model, "app", [])
  assert.deepEqual(removed.options.ports, [])
  assert.deepEqual(removed.options.links, {})
  assert.deepEqual(removed.model.packages, [])
  assert.deepEqual(removed.options.linkChoices, {})
  const rows = libraryLists(p, removed.options, removed.model)
  assert.deepEqual(rows.project, [])
  assert.deepEqual(rows.installed.map(x => [x.name, x.targets]), [["fmt", []]])
  assert.deepEqual(rows.manifestOnly, [])
  const rescanned = { ...removed.options, linkChoices: {} }
  assert.deepEqual(libraryLists(p, rescanned, removed.model).project, [])
})
test("取消最后一个尚未应用的链接不会安装库，也不创建空环境", () => {
  const p = sample()
  const added = editLinks(p, p.options, parseCmakeText(source), "app", [link("fmt")])
  const removed = editLinks(p, added.options, added.model, "app", [])
  assert.deepEqual(removed.options, p.options)
  assert.deepEqual(added.options.ports, ["fmt"])
  const again = editLinks(p, removed.options, removed.model, "app", [link("fmt")])
  assert.deepEqual(again, added)
})
test("删除一个 Boost 组件后只展示仍在使用的组件，保留仅声明的组件", () => {
  const p = sample()
  p.options.ports = ["boost-system", "boost-filesystem"]
  const doc = parseCmakeText(source +
    "find_package(Boost REQUIRED COMPONENTS system filesystem)\n" +
    "target_link_libraries(app PRIVATE Boost::system)")
  const removed = editLinks(p, p.options, doc, "app", [])
  const rows = libraryLists(p, removed.options, removed.model)
  assert.deepEqual(rows.project.map(x => x.name), ["boost-filesystem"])
  assert.deepEqual(removed.options.ports, ["boost-filesystem"])
  assert.deepEqual(rows.manifestOnly, [])
})
test("共享 OpenSSL 的最后一个导入目标删除后才移出清单，保留手写和平台依赖", () => {
  const p = sample()
  p.options.ports = ["openssl", "zlib"]
  const doc = parseCmakeText(source +
    "find_package(OpenSSL REQUIRED)\n" +
    "target_link_libraries(app PRIVATE OpenSSL::SSL OpenSSL::Crypto)")
  const first = editLinks(p, p.options, doc, "app", [link("OpenSSL::Crypto")])
  assert.deepEqual(first.options.ports, ["openssl", "zlib"])
  const last = editLinks(p, first.options, first.model, "app", [])
  assert.deepEqual(last.options.ports, ["zlib"])
  for (const guarded of [{ ...p, managed: false }, { ...p, portRules: [{name: "openssl", platform: "linux"}] }]) {
    assert.deepEqual(editLinks(guarded, first.options, first.model, "app", []).options.ports, p.options.ports)
  }
})
test("未安装的清单项随最后一个引用移除，未验证时仍保护原有依赖", async t => {
  const root = await mkdtemp(join(tmpdir(), "unlink-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, "vcpkg.json")
  const original = { name: "zlib", platform: "linux" }
  const raw = JSON.stringify({ dependencies: [original] })
  await writeFile(file, raw)
  const plan = new Plan(root)
  const options = { ...defaults, ports: ["zlib", "fmt"], links: {fmt: "fmt fmt::fmt"}, useVcpkg: true }
  await manifest(plan, options, raw)
  await writeFile(file, plan.changes[0].after!)
  const p = await discover(root)
  assert.deepEqual(p.addedPorts, ["fmt"])
  const doc = parseCmakeText(source + "find_package(fmt REQUIRED)\ntarget_link_libraries(app PRIVATE fmt::fmt)")
  const removed = editLinks(p, p.options, doc, "app", [])
  assert.deepEqual(libraryLists(p, removed.options, removed.model).project, [])
  assert.deepEqual(removed.options.ports, ["zlib"])
  const undo = new Plan(root)
  await manifest(undo, removed.options, p.manifestSource, true)
  assert.deepEqual(json(undo.changes[0].after!), { dependencies: [original] })
})
test("两个页面先后操作保留其他目标作用域，避免重复项", () => {
  const p = sample()
  const model = parseCmakeText(source + "add_library(core STATIC a.cpp)\n")
  const first = bindDependency(
    p,
    { model, options: p.options },
    false,
    "fmt",
    "fmt fmt::fmt",
    [{ target: "core", scope: "PUBLIC" }],
  )
  const next = editLinks(p, first.options, first.model, "app", [
    link("fmt"),
    link("fmt::fmt"),
  ])
  assert.deepEqual(next.model.targets[0].links, [link("fmt::fmt")])
  assert.equal(next.model.targets[1].links[0].scope, "PUBLIC")
  const last = editLinks(p, next.options, next.model, "app", [])
  assert.deepEqual(last.options.linkChoices.fmt, [
    { target: "core", scope: "PUBLIC" },
  ])
  assert.equal(last.model.packages.length, 1)
  assert.deepEqual(libraryLists(p, last.options, last.model).project[0].targets, ["core"])
})
test("系统模块与项目安装择一使用，交叉编译不引用主机模块", () => {
  const p = sample()
  p.availableModules = ["zlib"]
  const doc = parseCmakeText(source)
  const sys = editLinks(p, p.options, doc, "app", [link("zlib")])
  assert.deepEqual(sys.options.system, ["zlib"])
  assert.deepEqual(sys.options.ports, [])
  assert.deepEqual(sys.model.targets[0].links, [link("PkgConfig::CPPPLUS_0")])
  assert.deepEqual(
    editLinks(p, sys.options, sys.model, "app", []).options.system,
    [],
  )
  const cross = {
    ...p.options,
    targetEnv: "cross",
    vcpkgTriplet: "arm64-linux",
  }
  assert.deepEqual(
    editLinks(p, cross, doc, "app", [link("zlib")]).options.ports,
    ["zlib"],
  )
  assert.throws(
    () => editLinks(p, cross, doc, "app", [link("PkgConfig::zlib")]),
    /没有可用/,
  )
  p.options.ports = ["zlib"]
  assert.deepEqual(
    editLinks(p, p.options, doc, "app", [link("zlib")]).options.system,
    [],
  )
  p.portRules = [{ name: "zlib", platform: "windows" }]
  assert.throws(
    () => editLinks(p, p.options, doc, "app", [link("zlib")]),
    /平台/,
  )
})
test("误拼不留下部分变更，保留显式自定义链接和项目内目标", () => {
  const p = sample()
  const doc = parseCmakeText(source + "add_library(core a.cpp)\n")
  assert.throws(
    () => editLinks(p, p.options, doc, "app", [link("fmt"), link("fmt::typo")]),
    /fmt::typo/,
  )
  assert.deepEqual(doc.packages, [])
  assert.deepEqual(p.options.ports, [])
  const custom = editLinks(
    p,
    p.options,
    doc,
    "app",
    [link("my_vendor::foo")],
    true,
  )
  assert.match(
    linkMessages(
      p,
      custom.options,
      custom.model,
      custom.model.targets[0].links,
    )[0],
    /未识别/,
  )
  const local = editLinks(p, p.options, doc, "app", [link("core"), link("m")])
  assert.deepEqual(local.options.ports, [])
  assert.deepEqual(
    linkMessages(p, local.options, local.model, local.model.targets[0].links),
    [],
  )
  assert.throws(
    () => editLinks(p, p.options, doc, "app", [link("app")]),
    /自身/,
  )
})
test("新工程重建预览时保留依赖和原生链接", () => {
  const p = sample()
  p.existing = false
  const doc = previewCmakeModel(p, p.options)
  const added = editLinks(p, p.options, doc, "app", [link("dl"), link("fmt")])
  const result = previewCmakeModel(p, added.options)
  assert.deepEqual(result.targets[0].links.map((l) => l.value).sort(), [
    "dl",
    "fmt::fmt",
  ])
  const removed = editLinks(p, added.options, result, "app", [link("dl")])
  assert.deepEqual(previewCmakeModel(p, removed.options).targets[0].links, [
    link("dl"),
  ])
})
test("手写工程只维护独立的依赖区块，原文和被人工修改的内容受保护", () => {
  const p = sample()
  const text = source + "# handwritten\n"
  const doc = parseCmakeText(text)
  p.linkBase = linkBase(text, doc)
  assert.ok(p.linkBase)
  const added = editLinks(p, p.options, doc, "app", [link("fmt")])
  const result = withLinkBlock(text, p.linkBase, added.model)
  assert.ok(result.startsWith(text))
  assert.ok(linkBase(result, parseCmakeText(result)))
  assert.equal(withLinkBlock(result, p.linkBase, doc), text)
  for (const s of [
    result + "# edited\n",
    source + "target_link_libraries(app m)\n",
    source + "if(WIN32)\nendif()\n",
  ])
    assert.equal(linkBase(s, parseCmakeText(s)), undefined)
})
test("读取 vcpkg usage，遇到多个候选保留手动选择", () => {
  const usage =
    "find_package(Foo CONFIG REQUIRED)\ntarget_link_libraries(main PRIVATE Foo::foo)"
  assert.equal(usageMapping(usage), "Foo Foo::foo")
  assert.equal(usageMapping(usage + "\n" + usage), "")
  const p = sample()
  p.packageHints = { foo: usageMapping(usage) }
  const state = editLinks(p, p.options, parseCmakeText(source), "app", [
    link("foo"),
  ])
  assert.deepEqual(state.model.targets[0].links, [link("Foo::foo")])
})
test("已安装包从唯一 CMake 导出推断映射，有歧义时不猜", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "export-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(
    root,
    ".venv_cxx",
    nativeTriplet,
    nativeTriplet,
    "share",
    "foo",
  )
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "FooConfig.cmake"), "include(FooTargets.cmake)")
  const file = join(dir, "FooTargets.cmake")
  await writeFile(file, "add_library(Foo::bar STATIC IMPORTED)")
  assert.equal(await usageFor(root, defaults, "foo"), "Foo Foo::bar")
  await writeFile(
    file,
    "add_library(Foo::bar STATIC IMPORTED)\nadd_library(Foo::baz INTERFACE IMPORTED)",
  )
  assert.equal(await usageFor(root, defaults, "foo"), "")
})
test("显式链接 OpenSSL::Crypto 不带入 SSL 目标", () => {
  const p = sample()
  p.existing = false
  const first = editLinks(
    p,
    p.options,
    previewCmakeModel(p, p.options),
    "app",
    [link("OpenSSL::Crypto")],
  )
  assert.deepEqual(first.model.targets[0].links, [link("OpenSSL::Crypto")])
  assert.deepEqual(previewCmakeModel(p, first.options).targets[0].links, [
    link("OpenSSL::Crypto"),
  ])
})
test("Boost 组件共享声明，移除一个组件保留其余组件", () => {
  assert.equal(
    usageMapping(
      "find_package(Boost REQUIRED COMPONENTS system)\ntarget_link_libraries(main PRIVATE Boost::system)",
    ),
    "Boost Boost::system",
  )
  const p = sample()
  const deps = editLinks(p, p.options, parseCmakeText(source), "app", [
    link("boost-system"),
    link("Boost::filesystem"),
  ])
  assert.deepEqual(deps.model.packages[0].args, [
    "REQUIRED",
    "COMPONENTS",
    "system",
    "filesystem",
  ])
  const rest = editLinks(p, deps.options, deps.model, "app", [
    link("Boost::filesystem"),
  ])
  assert.deepEqual(rest.model.packages[0].args, [
    "REQUIRED",
    "COMPONENTS",
    "filesystem",
  ])
  assert.deepEqual(
    removeVcpkgDependency(rest.model, "Boost Boost::system", true),
    rest.model,
  )
})

test("包管理器修改 Crypto 作用域不扩大导入集合，重建预览也一致",()=>{
  const p=sample()
  p.existing=false
  const first=editLinks(p,p.options,previewCmakeModel(p,p.options),"app",[link("OpenSSL::Crypto")])
  const choices=linkedTargets(first.model,["OpenSSL::SSL","OpenSSL::Crypto"])
  choices[0].scope="PUBLIC"
  const next=bindDependency(p,first,false,"openssl",first.options.links.openssl,choices)
  const expected=[{value:"OpenSSL::Crypto",scope:"PUBLIC"}]
  assert.deepEqual(next.model.targets[0].links,expected)
  assert.deepEqual(previewCmakeModel(p,next.options).targets[0].links,expected)
})
test("解除面板新增的 Boost 链接完整保留手写组件列表，片段补充缺少的组件",()=>{
 const p=sample()
 p.managed=false
 const text=source+"find_package(Boost REQUIRED COMPONENTS system filesystem)\n"
 const model=parseCmakeText(text)
 p.linkBase=linkBase(text,model)
 const first=editLinks(p,p.options,model,"app",[link("boost-system")])
 const next=bindDependency(p,first,false,"boost-system",first.options.links["boost-system"],[])
 assert.equal(withLinkBlock(text,p.linkBase!,next.model),text)
 const snippet=linkSnippet(model,"","Boost Boost::system Boost::thread",[{target:"app",scope:"PRIVATE"}])
 assert.match(snippet,/find_package\(Boost REQUIRED COMPONENTS thread\)/)
})
test("未登记到 vcpkg 的旧声明只在最后一次引用消失后清理",()=>{
 const p=sample()
 const doc=parseCmakeText(source+"find_package(fmt REQUIRED)\nadd_library(core c.cpp)\ntarget_link_libraries(app PRIVATE fmt::fmt)\ntarget_link_libraries(core PUBLIC fmt::fmt)")
 const a=editLinks(p,p.options,doc,"app",[])
 assert.equal(a.model.packages.length,1)
 const b=editLinks(p,a.options,a.model,"core",[])
 assert.deepEqual(b.model.packages,[])
 assert.deepEqual(b.options.ports,[])
})
test("删除共享 pkg-config 链接只影响该前缀，保留其他前缀复用的模块",()=>{
 const p=sample()
 p.options.system=["fmt","zlib"]
 const doc=parseCmakeText(source+"find_package(PkgConfig REQUIRED)\npkg_check_modules(BOTH REQUIRED IMPORTED_TARGET fmt zlib)\npkg_check_modules(ONLY REQUIRED IMPORTED_TARGET zlib)\ntarget_link_libraries(app PRIVATE PkgConfig::BOTH PkgConfig::ONLY)")
 const a=editLinks(p,p.options,doc,"app",[link("PkgConfig::ONLY")])
 assert.deepEqual(a.model.pkgConfig.map(x=>x.prefix),["ONLY"])
 assert.deepEqual(a.options.system,["zlib"])
 const b=editLinks(p,a.options,a.model,"app",[])
 assert.deepEqual(b.model.packages,[])
 assert.deepEqual(b.options.system,[])
})
test("未安装的 Boost 端口可从本地端口清单识别，未知端口不自动写入",async t=>{
 const root=await mkdtemp(join(tmpdir(),"boost-port-"))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const p=sample()
 p.options.vcpkg=root
 const dir=join(root,"ports","boost-program-options")
 await mkdir(dir,{recursive:true})
 await writeFile(join(dir,"vcpkg.json"),JSON.stringify({name:"boost-program-options"}))
 const hint=await usageFor(root,p.options,"boost-program-options")
 assert.equal(hint,"Boost Boost::program_options")
 p.packageHints={"boost-program-options":hint}
 for(const value of ["Boost::program_options","boost-program-options"]){
   const a=editLinks(p,p.options,parseCmakeText(source),"app",[link(value)])
   assert.deepEqual(a.options.ports,["boost-program-options"])
   assert.deepEqual(a.model.packages[0].args,["REQUIRED","COMPONENTS","program_options"])
 }
 assert.equal(await usageFor(root,p.options,"boost-typo"),"")
})
test("手写工程保存映射，重新检测后仅能移除插件追加的端口",async t=>{
 const root=await mkdtemp(join(tmpdir(),"hand-ports-"))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const file=join(root,"vcpkg.json")
 const old={name:"zlib",platform:"linux"}
 const raw=JSON.stringify({description:"keep",dependencies:[old,"fmt"],"$cpp-plus-links":{fmt:"OldPkg OldPkg::old"}})
 await writeFile(file,raw)
 await writeFile(join(root,"CMakeLists.txt"),source)
 const o={...defaults,useVcpkg:true,ports:["fmt","zlib","spdlog"],links:{fmt:"NewPkg NewPkg::new",spdlog:"spdlog spdlog::spdlog"}}
 const plan=new Plan(root)
 await manifest(plan,o,raw,true)
 await writeFile(file,plan.changes[0].after!)
 const p=await discover(root)
 assert.equal(p.options.links.fmt,o.links.fmt)
 assert.deepEqual(p.addedPorts,["spdlog"])
 const undo=new Plan(root)
 await manifest(undo,{...o,ports:[],links:{}},p.manifestSource,true)
 const data=json(undo.changes[0].after!)
 assert.deepEqual(data.dependencies,[old,"fmt"])
 assert.deepEqual(data["$cpp-plus-links"],{fmt:o.links.fmt})
 assert.equal(data.description,"keep")
 assert.equal(data["$cpp-plus-added"],undefined)
})
