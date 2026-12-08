-- 回退只作废这把只读凭证，不删除审计记录。
UPDATE identity.admin_api_keys
SET revoked_at = COALESCE(revoked_at, now())
WHERE key_hash = decode('0f020e3f08ca816a9b5731a9cd6a520d0fc5ac9eb1b96c6e6ff15999443b28d5', 'hex');
