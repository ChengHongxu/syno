import { SPACE_LABEL } from "../lib/domain-labels.ts";

const OPERATION_LABELS: Record<string, string> = {
  "node.create": "新建页面",
  "node.delete": "删除页面",
  "node.move": "移动页面",
  "node.restore": "恢复页面",
  "node.setBlocks": "替换正文",
  "node.patchBlocks": "块级修改",
  "node.updateTitle": "修改标题",
  "node.setReviewState": "设置审阅状态",
  "record.create": "新建记录",
  "record.update": "修改记录",
  "collection.updateSchema": "修改数据库字段",
  "file.upload": "上传文件",
  "file.delete": "删除文件",
  "space.create": `创建${SPACE_LABEL}`,
  "grant.create": "授予权限",
  "grant.revoke": "撤销权限",
  "proposal.create": "提交提案",
};

export function operationLabel(op: string) {
  return Object.hasOwn(OPERATION_LABELS, op) ? OPERATION_LABELS[op] : undefined;
}
