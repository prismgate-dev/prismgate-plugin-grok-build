# Grok Build

PrismGate 官方 Grok Build 插件。使用 Grok Build OAuth 授权逐账号发现模型，支持文本对话和 Imagine 1.5 视频任务。插件独立使用 Build 订阅，网页账号仍由 Grok 网页插件管理。

## Device OAuth 授权

在支持 `device-oauth` 的 PrismGate 中打开 Grok Build，添加账号。授权期间可填写账号名称，默认使用 Grok Build。

1. 发起设备授权，打开显示的 xAI 验证链接，按提示输入或核对短码。
2. 在浏览器中确认授权，回到 PrismGate 等待账号自动保存。短码过期后请重新发起授权。
3. 刷新模型目录。添加多个账号时，请为每个账号分别授权。

### 备用方式 · 导入凭证

已有独立授权时，可选择「导入凭证」，填写账号名称并使用默认服务地址。支持直接粘贴 `refresh_token` 或包含 `refresh_token`、`access_token`、`client_id`、`expires_at` 的 JSON。也可单独导入 JWT 或以 `access_token=` 开头的不透明访问令牌，过期后需重新导入。

OAuth 的 `refresh_token` 可能在每次刷新后轮换。请勿将同一授权同时交给官方 CLI 或其他网关。令牌通过 PrismGate 的插件存储按账号保存。当前宿主的本地 SQLite 存储不提供字段级加密，请将数据目录和备份视为敏感文件。

## 模型、额度与视频

- 以每个账号的 Build `/models` 响应作为授权依据。只有上游明确列出的 `grok-composer-2.5-fast、grok-imagine-video-1.5` 等模型才会出现。
- 对话通过 PrismGate 的 `/v1/chat/completions` 调用。插件将 Chat 请求转换为 Build `/responses`，同时可处理 Responses 格式。当前宿主的原生执行 RPC 在收到完整上游响应后转发 SSE 分片。
- 视频使用 PrismGate 的 `/v1/videos` 创建和查询任务。插件在 Build 上提交后返回异步任务编号，后续查询保持原账号。默认时长、宽高比和分辨率可在插件设置修改，也可在请求中指定。首帧使用 image，参考图使用 reference_images。
- 明确的限流或周额度限制会返回可重试的 429，宿主可选择同一模型的下一个合格账号。已受理或无法确认受理状态的视频任务不会换账号重复提交。

实现依据为 [grok2api 的 Build OAuth、模型目录和视频适配器](https://github.com/chenyme/grok2api/tree/main/backend/internal/infra/provider/cli)。离线协议测试通过 `npm test` 运行。
