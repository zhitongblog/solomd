use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

// Capture the actual reqwest request, including its serialized body. No real
// provider credentials or network endpoints are used by these tests.
async fn capture_turn(
    model: &str,
    history: &[Value],
    tools: &Value,
    response: &str,
) -> (Value, TurnOutcome) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let response = response.to_string();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        let (body_start, body_len) = loop {
            let mut buf = [0u8; 4096];
            let n = socket.read(&mut buf).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..end]);
                assert!(headers.starts_with("POST /v1/chat/completions HTTP/1.1"));
                assert!(!headers.to_ascii_lowercase().contains("authorization:"));
                let len = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                break (end + 4, len);
            }
        };
        while bytes.len() < body_start + body_len {
            let mut buf = [0u8; 4096];
            let n = socket.read(&mut buf).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
        }
        let body: Value =
            serde_json::from_slice(&bytes[body_start..body_start + body_len]).unwrap();
        let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response);
        socket.write_all(reply.as_bytes()).await.unwrap();
        (body, ())
    });
    let req: ChatRequest = serde_json::from_value(serde_json::json!({
        "provider": "minimax", "api_format": "openai", "model": model,
        "messages": [], "base_url": format!("http://{addr}/v1")
    }))
    .unwrap();
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        openai_one_turn(
            None,
            "minimax-test",
            &req,
            "",
            history,
            tools,
            Arc::new(AtomicBool::new(false)),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    (server.await.unwrap().0, outcome)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn minimax_http_preserves_models_history_and_default_thinking() {
    let history = serde_json::json!([
        {"role":"system", "content":"You edit notes."},
        {"role":"user", "content":[
            {"type":"text", "text":"Describe this image"},
            {"type":"image_url", "image_url":{"url":"https://example.invalid/image.png", "detail":"high"}}
        ]},
        {"role":"assistant", "content":"<think>Keep this</think>", "reasoning_content":"Prior reasoning", "tool_calls":[
            {"id":"call_1", "type":"function", "function":{"name":"read_note", "arguments":"{}"}}
        ]},
        {"role":"tool", "tool_call_id":"call_1", "content":"Note content"}
    ]);
    let tools = serde_json::json!([{"type":"function", "function":{"name":"read_note", "parameters":{"type":"object", "properties":{}}}}]);
    for model in [
        "MiniMax-M3.1-Flash",
        "MiniMax-M3",
        "MiniMax-M2.7",
        "my-custom-model",
    ] {
        let (body, outcome) = capture_turn(model, history.as_array().unwrap(), &tools,
            "data: {\"choices\":[{\"delta\":{\"content\":\"Done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n").await;
        assert_eq!(body["model"], model);
        assert_eq!(body["messages"], history);
        assert_eq!(body["tools"], tools);
        assert_eq!(body["stream"], true);
        assert_eq!(body["stream_options"]["include_usage"], true);
        for field in [
            "thinking",
            "reasoning_effort",
            "reasoning_split",
            "service_tier",
        ] {
            assert!(body.get(field).is_none(), "unexpected {field}");
        }
        assert_eq!(outcome.text, "Done");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn minimax_streamed_reasoning_survives_tool_continuation_and_eof() {
    let response = concat!(
        "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"First \"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"then second\",\"content\":\"<think>legacy</think>\",\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"read_note\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20}}\n\n"
    );
    for ending in ["data: [DONE]\n\n", ""] {
        let (_, outcome) = capture_turn(
            "MiniMax-M3.1-Flash",
            &[],
            &serde_json::json!([]),
            &format!("{response}{ending}"),
        )
        .await;
        assert_eq!(outcome.reasoning_content, "First then second");
        assert_eq!(outcome.text, "<think>legacy</think>");
        assert_eq!(
            outcome.tool_uses,
            vec![("call_1".into(), "read_note".into(), serde_json::json!({}))]
        );
        assert_eq!((outcome.tokens_in, outcome.tokens_out), (10, 20));
        let mut assistant = serde_json::json!({"role":"assistant", "content":outcome.text, "tool_calls":[
            {"id":"call_1", "type":"function", "function":{"name":"read_note", "arguments":"{}"}}
        ]});
        preserve_minimax_reasoning("minimax", "MiniMax-M3.1-Flash", &outcome, &mut assistant);
        let history = vec![
            assistant,
            serde_json::json!({"role":"tool", "tool_call_id":"call_1", "content":"Result"}),
        ];
        let (body, _) = capture_turn(
            "MiniMax-M3.1-Flash",
            &history,
            &serde_json::json!([]),
            "data: [DONE]\n\n",
        )
        .await;
        assert_eq!(
            body["messages"][0]["reasoning_content"],
            "First then second"
        );
        assert_eq!(body["messages"][0]["content"], "<think>legacy</think>");
        assert_eq!(body["messages"][1]["tool_call_id"], "call_1");
        let mut unrelated = serde_json::json!({"role":"assistant"});
        preserve_minimax_reasoning("openai", "custom", &outcome, &mut unrelated);
        assert!(unrelated.get("reasoning_content").is_none());
    }
}

#[test]
fn minimax_regions_and_custom_paths_are_preserved() {
    for base in [
        "https://api.minimax.io/v1",
        "https://api.minimaxi.com/v1",
        "https://gateway.example.invalid/custom/v1",
    ] {
        assert_eq!(openai_base(Some(base)), base);
    }
}

#[tokio::test]
async fn issue_959_openai_tools_reasoning_effort_conflict_retries_with_none() {
    use std::sync::{Arc, Mutex};
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = seen_bodies.clone();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = sock.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = std::str::from_utf8(&buf[..pos]).unwrap();
                    let len = headers
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    if buf.len() >= pos + 4 + len {
                        let body: Value =
                            serde_json::from_slice(&buf[pos + 4..pos + 4 + len]).unwrap();
                        let effort = body
                            .get("reasoning_effort")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        seen_clone.lock().unwrap().push(body);
                        if effort.as_deref() == Some("none") {
                            let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                sse.len(),
                                sse
                            );
                            sock.write_all(resp.as_bytes()).await.unwrap();
                        } else {
                            let err = r#"{"error":{"message":"On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings.","type":"invalid_request_error","param":"reasoning_effort","code":null}}"#;
                            let resp = format!(
                                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                err.len(),
                                err
                            );
                            sock.write_all(resp.as_bytes()).await.unwrap();
                        }
                        break;
                    }
                }
            }
        }
    });

    let req: ChatRequest = serde_json::from_value(serde_json::json!({
        "provider": "openai",
        "api_format": "openai",
        "model": "gpt-6.3-astra",
        "messages": [{"role": "user", "content": "你好"}],
        "base_url": format!("http://{addr}/v1"),
        "thinking_effort": "high"
    }))
    .unwrap();
    let tools = serde_json::json!([{
        "type": "function",
        "function": {
            "name": "list_notes",
            "parameters": {"type": "object", "properties": {}}
        }
    }]);
    let history = vec![serde_json::json!({"role": "user", "content": "你好"})];
    let outcome = openai_one_turn(
        None,
        "req-959",
        &req,
        "sk-test",
        &history,
        &tools,
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .expect("should auto-retry with reasoning_effort=none and succeed");
    server.await.unwrap();

    assert_eq!(outcome.text, "你好");
    let bodies = seen_bodies.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0]["reasoning_effort"], "high");
    assert_eq!(bodies[1]["reasoning_effort"], "none");
}
