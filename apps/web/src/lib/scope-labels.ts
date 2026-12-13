export const SCOPE_LABELS = { personal: "生活", work: "工作", mixed: "通用/混合" } as const;
export type ContentScope = keyof typeof SCOPE_LABELS;
export const CONTENT_SCOPES: readonly ContentScope[] = ["personal", "work", "mixed"];
