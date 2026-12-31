# Kimi k3.2-flash 不能只替换 API Key (2026-12-31)

**症状**: 切换到 `https://api.kimi.com/coding` + `k3.2-flash` 后，沿用 DeepSeek 请求参数会被 API 以 400 拒绝。

**根因**: 该模型有两个强制约束：不接受 `thinking: {type: "disabled"}`；启用 thinking 后又要求 `temperature` 必须等于 `1`。项目原默认 `thinking=disabled` + `temperature=0.3`，因此只换 Key/Base URL/模型名无法工作。

**修复**: `llm.ts` 的 `modelRequestParams()` 同时服务普通 `chat()` 与流式 `chatStreamOnce()`，仅对 `k3.2-flash` 强制 `temperature=1` 和 `thinking=enabled`，其他模型保持原行为。`extractMessageText()` 对该模型拒绝「content 为空、只有 reasoning」的截断响应，避免把推理文本归档成正文。生产 `.env` 的 `LLM_MODEL` 与 `LLM_MODEL_PRO` 必须一起切换，否则长上下文自动选 Pro 时仍会请求旧模型。

**验证**: 使用真实 API 分别验证普通请求、SSE 流式请求和 mihomo 代理链路；`llm-kimi.test.ts` 固定两条代码路径的请求体约束。密钥只写服务器 `.env`，不进 git 或学习笔记。

**模式教训**:
- “OpenAI 兼容”只保证接口形状，不保证模型接受相同的 temperature/thinking 可选参数；换 provider 要用应用原始请求体先做最小真实调用。
- 普通与流式请求体是两份代码，模型兼容修复必须同时覆盖，避免只修翻译/摘要而漏掉 QA 流式回答。
- 模型返回的 `reasoning_content` 不是最终答案；验证时分别检查可见 `content` 与 reasoning 长度，不把推理文本当成功响应。
