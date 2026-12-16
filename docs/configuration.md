# 配置

在 profile 的 `cordis.patch.yml` 覆盖插件配置。无需修改底座或其他插件。

```yaml
- id: tokenworks-remote-controller
  config:
    reportedPlatform: desktop
    mirrorSessions: true
    maxConnections: 4
    syncConcurrency: 4
    historyLimit: 50
    # deviceName: 我的工作站
    # dataDirectory: /absolute/path/to/controller
```

- `deviceName` 默认系统主机名，最多 64 个字符，不能含控制字符。`maxConnections` 和 `syncConcurrency` 各为 1–8。每个连接同时最多为 4 个会话加载历史，所有连接共享 `syncConcurrency` 限额。`historyLimit` 为 1–50，影响首屏及分页。
- `mirrorSessions: false` 只管理连接，不发布远程会话或待办。自动连接由用户在已配对的电脑卡片中单独开启。数据目录默认为 `$DSH_HOME/tokenworks-remote-controller`，未设 `DSH_HOME` 时使用 `~/.dsh`。
- `reportedPlatform` 为 `desktop` 或显式的 `android`；后者会影响目标电脑和中继对本机的识别，仅供经批准的兼容部署使用。
- `loginClient: mobile` 是内置登记：`https://id.ustc.edu.cn/oidc`、`tokenworks-mobile`、`openid profile email offline_access`、`resource=claude-bootstrap-resource`、回调 `https://tokenworks.ustc.edu.cn/tokenworks/app/oauth/callback`。配置下发地址默认为 `https://id.ustc.edu.cn/ai/api/v1/bootstrap`。仅使用获得学校许可的登记和资源。
- `loginClient: host` 采用主机学校登录配置中的登记，而不读取其令牌。非 `ustc` 条目建议同时配置 `profileId`、`bootstrapUrl`。可成对覆盖 `issuer` 和 `clientId`，`scopes` 为非空字符串数组，可按实际登记指定 `resource`。
- 只有客户端已登记回环回调时才指定 `redirectUri: loopback`。`callbackPort: 0` 自动分配本机端口，或使用 1–65535 的登记端口。其他 HTTPS 回调需要复制链接完成认证。
- `development: true` 仅用于独立回环联调，要求 `bootstrapUrl` 指向本机 HTTP 的 `/bootstrap`。它不执行学校登录，使用独立的 `development/` 子目录。桌面设备身份仍需安全凭据服务。生产禁止开启。
