-- 0025: M6-4 SSO 登录流程支持
-- 1. credentials.kind 新增 'sso' 类型（用于 OIDC/SAML 登录凭据）
ALTER TABLE credentials DROP CONSTRAINT IF EXISTS credentials_kind_check;
ALTER TABLE credentials ADD CONSTRAINT credentials_kind_check
  CHECK (kind IN ('pat','password','oauth','sso'));
