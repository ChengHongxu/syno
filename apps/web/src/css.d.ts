/* CSS Module 类型声明，让 TypeScript 识别 *.module.css 导入 */
declare module "*.module.css" {
  const classes: Record<string, string>;
  export default classes;
}

declare module "*.css";
