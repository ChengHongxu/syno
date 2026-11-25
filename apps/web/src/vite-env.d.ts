/* Vite 客户端环境变量声明（配合 import.meta.env.DEV 静态替换） */
interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
