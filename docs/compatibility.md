# 兼容性

0.18.1 起只使用安全通道 `tokenworks-channel/2`。它与中继协议 `tokenworks-relay/1`、伴侣协议 `hello.major = 1` 分别版本化。通道版本与平台登记也是两项独立条件：移动平台兼容模式不改变通道版本。

| SDK | 会话数据 | 客户端依赖 | 自动化环境 |
| --- | --- | --- | --- |
| 0.2.2-rc.5 | 按 ID 与元数据准备 | React 18、Zod 4.4.3、Cordis 4.1 | `tools/package-lock.legacy.json` |
| 0.3.0-rc.1 | 内存 SessionData | React 19、Zod 4.6.6、Cordis 4.2 | `package-lock.json` |

DSH 的引擎与核心包声明接受 0.2.2-rc.5 所在版本线和 0.3.0-rc.1 起的 0.3.x 版本线；0.2.3 和 0.4 不在范围内。范围不等于已对全部版本实机认证。旧版没有独立的 SessionData 和 SessionStore 包。`npm run test:matrix -- next` 在有稳定 0.3.x 发行版时检查最新的小版本。

旧版没有 `settings.notice` 时，仍可从设置分区图标和页面查看待处理项。如果其他服务已占用该单一位置，插件不替换它。官方新建路由依赖 `uiWorkspace.openWorkspace`；没有兼容导航时远程工作区仍不允许创建本地任务。

目标需支持桌面身份及 `sessions.list`、`sessions.follow`、`sessions.prompt`。其他能力由每次 hello 的结果决定；搜索、图片、模型、审批、提问、新建和停止分别降级。桌面平台与学校登记的授权互相独立。
