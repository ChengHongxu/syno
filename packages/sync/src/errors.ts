import { AppError } from "@syno/shared";

/** 投影为空：几乎总是加载/解析出错，绝不能当成「用户清空了文档」落库 */
export class EmptyDocError extends AppError {
  constructor(nodeId: string) {
    super("conflict", `拒绝用空文档覆盖节点 ${nodeId}：协作态为空通常意味着加载失败`);
  }
}
