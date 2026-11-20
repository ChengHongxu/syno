/**
 * 粘贴降级兼容导出入口。
 *
 * `synoExtensions()` 直接引入轻量无 zod/markdown 静态依赖的 `./clipboard-extension.js`；
 * 本文件保持既有全量导出（含同步 `pasteNodesFromText`），兼容单测与脚本直接引用。
 */
export * from "./clipboard-extension.js";
export { pasteNodesFromText } from "./clipboard-markdown.js";
