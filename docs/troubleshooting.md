# 连接排障

先看「本机信息与连接诊断」。运行诊断会通过现有登录读取配置、申请单次发现票据并验证电脑凭据，不发起配对。复制报告前可展开技术详情。不要附上完整回调链接、票据、令牌或聊天内容。

| 状态 | 下一步 |
| --- | --- |
| `login-required` / `login-expired` | 在设置页重新登录。回调链接只可使用一次。 |
| `login-record-mismatch` / `login-record-invalid` | 确认登记、系统账号及钥匙串状态。必要时重置学校登录，设备身份会保留。 |
| `login-cleanup-failed` | 本机记录未删除。检查目录权限，重试清理后再关闭桌面。 |
| `secret-store-unavailable` | 解锁系统钥匙串。插件不会改用不安全的后端。 |
| `device-role-unavailable` | 检查客户端登记、产品版本及学校授权；联系学校服务维护者。 |
| `connection · channel-version` | 两端安全通道版本不一致。更新主控至 0.18.1 或更高版本、目标电脑至支持通道 v2 的版本，重启后重连。不要清除配对或切换上报平台。 |
| `desktop-enroll-rejected` / `upgrade-required` | 请升级目标插件，确认中继版本策略和桌面身份兼容。 |
| `host-offline` | 开启目标端远程控制。已配对连接会自动恢复，也可刷新电脑。 |
| `revoked` | 确认撤销原因。确需重新授权时，在两端确认后显式清除旧配对并重新核对数字。 |
| `isolation-unavailable` | 检查会话控制器和工作区服务版本，就绪后重新同步。 |
| `mirror-failed` | 配对已完成。先看提示下方的失败阶段和错误码，再点「重新同步」。`sessions.open` 是打开目标会话，`session.publish` 和 `workspace.attach` 是本机注册和关联。仍失败时提供脱敏报告中的 `links[].failures`。 |
| `session.publish · internal` | 0.18.1 的镜像上下文缺少 Windows 桌面组件注册工具时用到的服务。升级主控至 0.18.2 或更高版本并重启；不需要清除配对。 |
| `prompt-uncertain` | 先在目标电脑或历史中确认任务是否已开始。必要时在原会话使用原请求编号重试，不要直接再次发送相同任务。 |
| `cancel-unconfirmed` | 在目标电脑确认任务状态，必要时在目标端停止。 |

无界面诊断在 Host 中调用：

```js
import { probe } from '@ustc/tokenworks-remote-controller/probe'
const report = await probe(ctx, { ...controllerConfig, userAgent }, signal)
```

传入与主控相同的数据目录和完整登录登记。`ok: true` 并且 `verified > 0` 仅表示可发现至少一台签名有效的电脑，不等于已经完成配对或双机验收。不要在独立进程中并发使用同一目录。
