# TokenWorks 电脑互控插件开发计划

> 历史设计稿，不是当前安装说明。现行版本使用官方主会话页和独立的连接设置，支持多台目标电脑。部署、兼容性与验证条件见 [README](README.md) 和 [测试说明](docs/testing.md)。

## 1. 目标与范围

在 TokenWorks 桌面增加「连接另一台电脑」入口。同一学校账号下，电脑 A 发现电脑 B，经 B 本机确认后，可以查看 B 的工作区和会话、新建会话、发消息、跟随实时输出、停止当前回合，以及处理 B 允许远程回答的审批和提问。任务、工具、模型配置和工作区都留在 B；关闭 A 不应中止 B 上的任务。

复用学校 OIDC、`ai-bootstrap` 和现有中继；不自建生产账号服务，不重写加密或中继协议。首版不做屏幕共享、键鼠控制、文件浏览、远程终端、权限预设修改或任意 DSH RPC 转发。每一条控制方向独立授权：A 控制 B，不意味着 B 自动获得控制 A 的权限。

## 2. 实现结构

| 组件 | 职责 | 改动位置 |
| --- | --- | --- |
| A：桌面主控 Host | 获取授权、发现电脑、验证 B 的签发凭据、建立端到端加密连接、保存设备身份、管理订阅与重连 | 新增 `tokenworks/edition/plugins/tokenworks-remote-controller/` |
| A：桌面主控界面 | 提供电脑列表和独立「远程会话」面板，明确标示当前电脑；只调用类型化 Typert 接口 | 新插件 `src/client.ts` / `./client` 入口 |
| B：现有被控插件 | 接受桌面设备配对；继续处理会话与审批，负责最终权限判断 | `tokenworks/edition/plugins/tokenworks-remote/` |
| 共享协议与加密 | 复用 `companion-protocol`、`channel-core` 和 Noise 握手；将 `desktop` 纳入设备平台类型 | `tokenworks-mobile/packages/`、协议文档与契约用例；同步 TokenWorks vendor |
| 学校服务 | OIDC 登录；`ai-bootstrap` 从获准客户端签发 `device` 票据；现有中继验签并转发 | 优先使用现有获准配置；不假定必须新增 OIDC 客户端或修改中继代码 |

## 3. 实施顺序

### 阶段一：验证学校生产接入

1. 用已经能正常登录的自行构建版建立基线，确认它使用的机构配置及 B 的被控功能。沿用配置下发，不把生产客户端参数硬编码进插件。
2. 实现独立于界面的票据探针。当前桌面纯 OIDC 路径只接受 Bearer；按移动端流程给桌面 OIDC 增加可选 DPoP 支持，覆盖授权码交换、刷新和资源请求。已签发的普通 Bearer 令牌不能事后绑定；启用 DPoP 时按需重新授权。不影响未启用 DPoP 的登录路径。
3. 探针从 bootstrap 读取 `remote`，向 `POST /relay/tickets` 申请 `role: device`，再调用学校中继 `GET v1/hosts`。记录状态码和错误类别，不打印令牌、票据或私钥。

**通过条件：** 用正常用户登录获得设备票据，并经学校中继看到同账号下的 B。客户端不需要持有学校签名私钥。如果当前客户端只有 `remote_host`、没有 `remote_device`，请服务维护者对获准客户端开通设备角色；若已有授权则无需新增登记。该项未通过不阻止本地开发，但不能标记为学校生产接入完成。

### 阶段二：实现配对、身份与连接生命周期

- A 从 `GET v1/hosts` 获取并验证 B 的签发凭据，核对签发方、受众、有效期、账号和 `hostId`；只使用已验证的通道公钥做 Noise 握手。连接 `v1/device` 时申请绑定 `hostId`、`deviceId` 的新票据，不复用发现用票据。
- A 的 DPoP 密钥和设备身份密钥分开，由系统密钥设施保护；渲染进程不接触私钥、票据或令牌。按账号与目标电脑隔离配对记录。退出或切换账号时关闭旧连接，清除旧会话视图，取消未完成请求。
- 首次连接在两端展示 6 位核对码，B 本机确认后才登记。重连使用原设备身份，B 吊销后禁止继续重连，不能自动重新发起配对。
- 先更新 `pairing.md`、`companion-v1.md`、伴侣协议校验器和契约用例，允许 `enroll.platform` 与 `hello.client.platform` 使用 `desktop`；再更新 B 的校验和设备列表。先发布兼容的 B，再开放 A 的入口。旧 B 不支持时提示升级，不伪报手机平台。

**通过条件：** B 拒绝或尚未确认时不能读会话；A 重启后原配对可用；吊销后在线连接关闭且旧身份无法重连；既有 Android、iOS、鸿蒙配对仍可用。

### 阶段三：接入会话和审批界面

- 实现 `workspaces.list`、`sessions.watch` / `sessions.list`、`sessions.open` / `sessions.page`、`sessions.create`、`sessions.prompt`、`sessions.cancel`，以及 `approvals.*`、`questions.*`。主控 UI 用独立面板，不替换本机工作台。
- 先订阅列表变化，再取快照；重连重新 `hello` 和订阅。用 `sinceSeq` 和 `refresh` 补会话内容，兼容 `delta` 与 `snapshot` 两种响应。发送超时重试沿用原 `requestId`，防止重复执行。
- B 保持当前审批策略；`desktopOnly` 的允许操作留在 B，主控端不可批准。竞答遵循现有规则：第一条有效回答生效，其他客户端同步处理结果。审计日志保留设备、时间和操作类型，不记录会话正文。

**通过条件：** A 发起的任务在 B 上执行；A 断线期间 B 继续运行，重连补齐结果；重复提交不重复执行；A 无法批准 `desktopOnly` 操作。

### 阶段四：联调与交付

| 验收层级 | 做什么 |
| --- | --- |
| 协议与本地端到端 | 用回环中继和 `dev-issuer` 运行协议契约、通道测试向量，以及现有桥接的 `e2e.test.mjs`、`account.test.mjs` 和 `approvals.test.mjs`。新增桌面配对、旧 B 拒绝、吊销及切号竞态的覆盖。开发签发方不用于生产。 |
| 真实桌面 | 用两台 TokenWorks 开发构建验证主控面板和 B 的原生确认；覆盖拒绝配对、离线、断线重连、重复提交、审批竞答和账号切换。 |
| 学校生产中继 | 两台电脑使用同一获准学校账号，在不同网络完成登录、发现、配对、执行、断线恢复和吊销；验证另一个账号看不到 B，且手机远程与原有登录不回归。 |
| 发行 | 接入 `edition/distribution.json`、`tools/build-client-bundles.mjs`、`tools/upstream/SOURCES.json` 和发布说明。主控入口在学校配置不可用时显示原因；B 的被控功能继续默认关闭。 |

**交付判定：** 真实双机通过学校中继的测试不可由本地开发中继替代。第一笔开发提交应是主控票据探针及其测试，不先写界面。

## 4. 源码入口

- `~/reference/tokenworks/edition/plugins/dsh-oidc/src/host/oidc.js`：桌面 OIDC 登录与刷新。
- `~/reference/tokenworks/edition/plugins/tokenworks-remote/lib/{issuer,secure-connection,companion-host}.js`：签发方接入、被控端握手和会话分发。
- `~/reference/tokenworks-mobile/docs/protocol/{auth,pairing,relay,companion-v1}.md`：线上登录、配对、发现与会话契约。
- `~/reference/tokenworks-mobile/tools/test-device/`：本地端到端主控参考，不直接作为生产插件依赖。
- `~/reference/tokenworks-mobile/server/relay/DEVELOPMENT.md`：本地中继与开发签发方说明。
