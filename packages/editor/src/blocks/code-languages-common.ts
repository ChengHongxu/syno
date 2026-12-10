/**
 * 延迟加载入口：把 lowlight 核心与 common 语言集（37 种常用语言）拆进独立异步 chunk，
 * 避免打开普通文档或开发期启动时把全部高亮语法打进首屏或编辑器主包。
 */
import { common, createLowlight } from "lowlight";

export { common, createLowlight };
