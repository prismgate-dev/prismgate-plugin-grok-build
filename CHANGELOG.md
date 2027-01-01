# 更新日志

## 1.4.1
- 清单声明 `mediaHosts`（`*.x.ai`、`*.grok.com`、`assets.grok.com`）与 `identityMissingHint: '未识别当前 Grok Build 账号'`。

## 1.4.0
- `endpoint()` 返回 `execution: 'plugin'`，同时保留 `mode: 'web'`，旧宿主仍可走插件执行。
- 账户信息返回 `identityMissingHint: '未识别当前 Grok Build 账号'`。当前清单校验尚未接受该新字段，因此先由运行时声明。
- 配置优先读取 `ctx.config.get()`，没有该方法时回落 `ctx.getConfig()` 与 `plugin-config/grok-build`。
- 保留 Device OAuth、7 个模型发现路径与原有单测。

## 1.3.2
- 统一状态徽章文案为标准 `ready/total 可用` / `未登录`，与全部官方及社区插件对齐。

## 1.3.1
- 补齐标准多账号故障转移 `cooldownScope` 粒度声明：周额度耗尽返回 `cooldownScope: 'account'`，单模型 429 限流返回 `cooldownScope: 'model'`。

## 1.3.0
- 接入 `/v1/user` 与 `/v1/billing` 接口及 JWT 订阅等级解析，自动展示账号昵称、脱敏邮箱（支持点击查看完整邮箱）、订阅档位、账期重置日与可见模型数。
- 设备授权登录（`deviceAuthPoll`）完成后自动同步账号资料与全量多模态模型目录，未自定义名称时自动使用账号昵称。

## 1.2.0
- 新增多模态生图/改图支持（`grok-imagine-image`、`grok-imagine-image-pro`，接入 `/v1/images/generations` 与 `/v1/images/edits`）。
- 升级模型发现逻辑：拉取 `/v1/models` 文本模型的同时，对 `/v1/images/generations` 与 `/v1/videos/generations` 执行零消耗权限探活，自动暴露账号可用的多模态生图与 `grok-imagine-video-1.5` 视频模型。
- 独立配置新增默认生图宽高比（`defaultImageAspectRatio`）与默认生图张数（`defaultImageCount`）。
- 移除「使用说明」中冗余的 Device OAuth 指引卡片，登录入口统一收敛在「登录账号」页签。

## 1.1.0

- 接入 PrismGate 原生设备授权，浏览器确认后自动保存账号，支持等待、降频、过期和拒绝状态。
- 保留手动导入凭证和已有账号，沿用多账号独立刷新与轮换存储。

## 1.0.0

- 支持 Grok Build Device OAuth 凭证导入、自动刷新和按账号保存轮换结果。
- 逐账号发现已授予的文本及视频模型。HTTP 429 和已识别的周额度限制交由宿主切换候选账号。
- 支持对话 JSON 和 SSE 格式，以及 Imagine 1.5 异步视频提交、查询和结果回收。
