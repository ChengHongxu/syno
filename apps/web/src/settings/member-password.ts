export const MEMBER_PASSWORD_MIN_LENGTH = 8;
export const MEMBER_PASSWORD_MAX_LENGTH = 1024;

export function memberPasswordError(password: string, retrying: boolean): string | undefined {
  if (!password) return retrying ? "请重新输入初始登录密码。" : undefined;
  if (password.length < MEMBER_PASSWORD_MIN_LENGTH || password.length > MEMBER_PASSWORD_MAX_LENGTH) {
    return `初始登录密码长度须为 ${MEMBER_PASSWORD_MIN_LENGTH}–${MEMBER_PASSWORD_MAX_LENGTH} 位。`;
  }
}
