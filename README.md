# Grok Build

PrismGate 官方 Grok Build 插件。使用 Grok Build OAuth 授权逐账号发现模型，支持文本对话和 Imagine 1.5 视频任务。插件独立使用 Build 订阅，网页账号仍由 Grok 网页插件管理。

## Device OAuth 授权

您可以使用以下 PowerShell 7 脚本为 PrismGate 取得一份独立的设备授权。脚本访问 xAI 的设备授权和令牌端点，只显示验证地址及短验证码。请在浏览器打开该地址并完成授权。成功后，脚本将凭证 JSON 放入剪贴板，供下一步粘贴。

```powershell
& {
  $clientId = 'b1a00492-073a-47ea-816f-4c329264a828'
  $auth = 'https://auth.x.ai/oauth2'
  $headers = @{
    'x-grok-client-version' = '2.0.15'
    'x-grok-client-surface' = 'ui'
  }
  $scope = 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write'
  $device = Invoke-RestMethod "$auth/device/code" -Method Post -Headers $headers `
    -MaximumRedirection 0 -ContentType 'application/x-www-form-urlencoded' `
    -Body @{ client_id = $clientId; scope = $scope; referrer = 'grok-build' }
  Write-Host "请打开 $($device.verification_uri) 并输入 $($device.user_code)"
  $interval = if ($device.interval -gt 0) { [int]$device.interval } else { 5 }
  $lifetime = if ($device.expires_in -gt 0) { [int]$device.expires_in } else { 1800 }
  $deadline = [DateTimeOffset]::UtcNow.AddSeconds($lifetime)
  while ([DateTimeOffset]::UtcNow -lt $deadline) {
    Start-Sleep -Seconds $interval
    $token = Invoke-RestMethod "$auth/token" -Method Post -Headers $headers `
      -MaximumRedirection 0 -ContentType 'application/x-www-form-urlencoded' `
      -SkipHttpErrorCheck -StatusCodeVariable status -Body @{
        client_id = $clientId
        grant_type = 'urn:ietf:params:oauth:grant-type:device_code'
        device_code = $device.device_code
      }
    if ($status -eq 200 -and $token.access_token) {
      @{
        access_token = $token.access_token
        refresh_token = $token.refresh_token
        client_id = $clientId
        expires_at = [DateTimeOffset]::UtcNow.AddSeconds([double]$token.expires_in).ToUnixTimeSeconds()
      } | ConvertTo-Json -Compress | Set-Clipboard
      Write-Host '授权成功。请将剪贴板内容粘贴到 PrismGate 的 API Key 输入框。'
      return
    }
    if ($token.error -eq 'authorization_pending') { continue }
    if ($token.error -eq 'slow_down') { $interval += 5; continue }
    throw "设备授权失败（HTTP $status），请重新开始。"
  }
  throw '设备授权已过期，请重新开始。'
}
```

1. 在 PrismGate 的 Grok Build 插件中添加 API Key 账号。若界面要求填写服务地址，使用 https://cli-chat-proxy.grok.com/v1 。
2. 将剪贴板里的 JSON 粘贴到 API Key 字段，保存后清除剪贴板内容。也可填写独立授权的 `refresh_token` 或 JWT access_token。若 access_token 是不透明字符串，请写成 `access_token=` 后接令牌，或使用 JSON。只导入 access_token 时，过期后需要重新导入。
3. 刷新模型目录。添加多个账号时，为每个账号分别完成授权。

OAuth 的 `refresh_token` 可能在每次刷新后轮换。请勿将同一授权同时交给官方 CLI 或其他网关。令牌通过 PrismGate 的插件存储按账号保存。当前宿主的本地 SQLite 存储不提供字段级加密，请将数据目录和备份视为敏感文件。

## 模型、额度与视频

- 以每个账号的 Build `/models` 响应作为授权依据。只有上游明确列出的 `grok-composer-2.5-fast、grok-imagine-video-1.5` 等模型才会出现。
- 对话通过 PrismGate 的 `/v1/chat/completions` 调用。插件将 Chat 请求转换为 Build `/responses`，同时可处理 Responses 格式。当前宿主的原生执行 RPC 在收到完整上游响应后转发 SSE 分片。
- 视频使用 PrismGate 的 `/v1/videos` 创建和查询任务。插件在 Build 上提交后返回异步任务编号，后续查询保持原账号。默认时长、宽高比和分辨率可在插件设置修改，也可在请求中指定。首帧使用 image，参考图使用 reference_images。
- 明确的限流或周额度限制会返回可重试的 429，宿主可选择同一模型的下一个合格账号。已受理或无法确认受理状态的视频任务不会换账号重复提交。

实现依据为 [grok2api 的 Build OAuth、模型目录和视频适配器](https://github.com/chenyme/grok2api/tree/main/backend/internal/infra/provider/cli)。离线协议测试通过 `npm test` 运行。
