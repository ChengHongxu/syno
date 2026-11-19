/// 离线提交队列条目
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct OfflineQueueEntry {
    pub id: String,
    pub op_name: String,
    pub payload: serde_json::Value,
    pub token: String,
    pub queued_at: i64,
    pub attempts: u32,
}

/// 同步检查点
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SyncCheckpoint {
    pub workspace_id: String,
    pub device_id: String,
    pub last_seq: i64,
    pub recorded_at: i64,
}

/// 推送令牌注册
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PushToken {
    pub principal_id: String,
    pub platform: String,   // "macos" | "windows" | "linux"
    pub token: String,
    pub registered_at: i64,
}

/// 检查点是否需要更新（新 seq 大于已记录的 seq）
pub fn should_update_checkpoint(current: &SyncCheckpoint, new_seq: i64) -> bool {
    new_seq > current.last_seq
}

/// 构造离线提交请求体
pub fn build_offline_submit_body(
    idempotency_token: &str,
    op_name: &str,
    payload: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "idempotencyToken": idempotency_token,
        "opName": op_name,
        "payload": payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_update_logic() {
        let cp = SyncCheckpoint {
            workspace_id: "ws1".into(),
            device_id: "dev1".into(),
            last_seq: 100,
            recorded_at: 0,
        };
        assert!(should_update_checkpoint(&cp, 101));
        assert!(!should_update_checkpoint(&cp, 100));
        assert!(!should_update_checkpoint(&cp, 99));
    }

    #[test]
    fn offline_submit_body_shape() {
        let body = build_offline_submit_body(
            "tok-abc",
            "node.create",
            serde_json::json!({"title": "test"}),
        );
        assert_eq!(body["idempotencyToken"], "tok-abc");
        assert_eq!(body["opName"], "node.create");
    }

    #[test]
    fn queue_entry_roundtrip() {
        let entry = OfflineQueueEntry {
            id: "1".into(),
            op_name: "node.create".into(),
            payload: serde_json::json!({}),
            token: "tok".into(),
            queued_at: 1234567890,
            attempts: 0,
        };
        let json = serde_json::to_string(&entry).unwrap();
        let back: OfflineQueueEntry = serde_json::from_str(&json).unwrap();
        assert_eq!(back.id, "1");
        assert_eq!(back.attempts, 0);
    }
}
