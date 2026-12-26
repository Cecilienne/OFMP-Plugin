# OFMP-Plugin

OFMP 的插件源码、构建脚本和插件专用测试。

主程序仓库 [OFMP](../OFMP/) 负责插件宿主、插件市场和内置商店；本仓库负责插件本身。OFMP 仓库不再包含插件源码或 `Local-plugin` 预装目录；运行时应用会在程序或开发仓库根目录自动创建 `Local-plugin`，用户从内置插件商店安装所需插件。

## 目录结构

    plugins/                              插件源码（每个子文件夹一个插件）
    scripts/build/build-image-trace-plugin.mjs  道路描摹插件构建脚本
    scripts/build/image-trace-engine/     道路描摹 worker 源码
    scripts/build/image-trace-plugin/     道路描摹插件入口模板
    scripts/build/build-plugin-store.mjs  内置商店打包脚本
    tests/plugins/                        插件专用测试

## 插件列表

- `ofmp.ai.chat` 1.1.0：AI 对话，支持自然语言直接绘制点、线、面和文字标注。
- `ofmp.collab` 1.0.0：协作联机，手动信令 WebRTC + Yjs 点对点同步。
- `ofmp.image.trace` 1.3.0：道路描摹和 AI 识别道路。
- `ofmp.sample.hello` 1.0.0：最小 Hello 示例。
- `ofmp.sample.stats` 1.0.0：项目统计示例。

## 开发与测试

需要 Node.js 20+。本仓库必须与 `OFMP` 仓库放在同一父目录（本仓库的测试通过相对路径 `../OFMP` 使用宿主代码，商店构建也默认写入 `../OFMP/assets/plugin-store`）。

安装构建依赖（商店打包使用 `fflate`）：

    npm install --ignore-scripts

运行插件专用测试：

    npm test

这些测试需要同级 `../OFMP` 仓库；其中宿主侧测试仍由 OFMP 仓库自己的 `npm run test:plugins` 运行。

重新生成道路描摹插件（会覆盖 `plugins/ofmp.image.trace/`）：

    npm run build:image-trace

重新打包 OFMP 内置插件商店：

    npm run build:store

该命令读取 `plugins/`，重新生成 `../OFMP/assets/plugin-store/plugins/*.zip` 和 `../OFMP/assets/plugin-store/catalog.json`。`assets/plugin-store` 是 OFMP 的发布物，修改插件后需要在本仓库运行此命令并同步提交到 OFMP。可以用环境变量 `OFMP_PLUGIN_STORE_ROOT` 指定其他输出目录。

插件格式、宿主 API、商店规则和安全边界见 [OFMP 插件制作规范](../OFMP/docs/PLUGINS.md)。

本仓库不保存 `Local-plugin` 预装副本；应用运行时安装的插件位于 OFMP 根目录（或打包程序目录）的 `Local-plugin/`，该目录不进入 OFMP 仓库。
