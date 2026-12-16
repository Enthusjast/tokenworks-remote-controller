import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { RemoteFailure, type ViewStore } from './view-store'

const messages = new Map(Object.entries({
  'invalid-configuration': '配置无效，请检查插件配置中的地址、平台和登录登记。',
  'school-signin-unavailable': '学校登录登记不可用。请检查学校登录条目或 issuer 与 clientId。',
  'school-profile-missing': '未找到指定登录条目，请检查 profileId。',
  'school-config-required': '请同时配置 bootstrapUrl 和 profileId。',
  'login-required': '请先登录学校账号，再刷新电脑。',
  'login-expired': '学校登录已过期，请重新登录。',
  'login-failed': '登录没有完成。请重新发起登录，并使用最新的完整回调链接。',
  'login-record-invalid': '无法读取已保存的学校登录。请确认系统钥匙串正常，再重置登录记录。',
  'login-record-mismatch': '保存的登录属于其他客户端登记。请恢复原配置或重置登录记录。',
  'login-cleanup-failed': '当前会话已退出，但未能清除本机记录。请检查目录权限并重试清理。',
  'browser-unavailable': '系统浏览器无法打开，请检查桌面外部链接权限。',
  'callback-unavailable': '登录回调端口不可用，请检查是否被占用。',
  'dpop-required': '登录未绑定到此设备，请退出后重新登录。',
  'device-role-unavailable': '学校未下发设备角色。请核对客户端登记和产品版本，联系学校维护者确认 remote_device 授权。',
  'remote-unavailable': '学校远程服务暂不可用，请稍后重试。',
  'desktop-services-missing': '需要桌面服务，请在词元工坊桌面端使用此功能。',
  'secret-store-unavailable': '请解锁系统钥匙串或启用安全的凭据存储，然后重试。',
  'identity-unavailable': '无法读写本机配对身份，请检查凭据存储和目录权限。不会自动换密钥。',
  'preferences-unavailable': '未能保存设备偏好，请检查数据目录权限。',
  'desktop-enroll-rejected': '目标电脑未接受桌面配对，请升级被控插件并核对设备。',
  'upgrade-required': '设备版本不兼容，请检查学校版本要求并升级两端插件。',
  'channel-version': '两端的安全通道版本不一致。本机使用 v2，请将两端词元工坊和远程插件更新到兼容版本后再连接。无需清除配对。',
  'declined': '目标电脑拒绝了配对，请联系目标电脑的使用者。',
  'timeout': '配对确认超时，请重新连接并及时核对数字。',
  'connection-timeout': '连接超时，请检查目标电脑和网络。',
  'connection-limit': '已达到同时连接上限，请先断开一台电脑。',
  'host-offline': '目标电脑离线，请在目标端开启远程控制。已配对设备上线后会自动恢复。',
  'host-unavailable': '目标电脑不在已验证列表中，请刷新电脑。',
  'revoked': '信任已撤销。不会自动重新配对。需要重新授权时，请先断开并明确清除此配对。',
  'revocation-save-failed': '信任已撤销，但未能保存本地标记，请检查凭据存储。',
  'blocked': '设备或账号已停用，请联系学校维护者。',
  'busy': '有操作尚未完成，请稍后重试。',
  'enroll-blocked': '目标端暂停接收信任请求，请检查远程设置。',
  'enroll-limited': '配对请求过于频繁，请稍后重试。',
  'device-limit': '目标电脑已达到设备上限，请在目标端清理不再使用的设备。',
  'request-timeout': '提交结果尚未确认，请先在目标电脑核对。',
  'disconnected': '连接中断。已启动的远程任务不会因此停止。',
  'network': '网络请求失败，请检查网络连接。',
  'not-connected': '远程连接未就绪，请先恢复连接。',
  'stale-view': '账号或目标已改变，请核对最新状态。',
  'approval-gone': '目标电脑已处理这条审批。',
  'approval-blocked': '只能在目标电脑上允许此操作。',
  'question-gone': '目标电脑已处理这组提问。',
  'question-late': '目标电脑已经自行回答。',
  'answer-incomplete': '问题或选项可能有更新，请逐题核对后再提交。',
  'rate-limited': '请求过于频繁，请稍后重试。',
  'protocol-error': '通信数据异常，请核对两端版本后重新连接。',
  'handshake-failed': '加密握手未完成，请刷新电脑并检查两端时间。',
  'relay-error': '中继暂时不可用，请检查网络后重试。',
  'relay-unauthorized': '中继拒绝设备票据，请刷新电脑或重新登录。',
  'ticket-rejected': '设备票据未获接受，请核对系统时间并重新登录。',
  'already-resolved': '另一端已经处理此请求，请查看最新进度。',
  'not-supported': '目标端不支持此操作，请检查被控插件版本。',
  'too-large': '消息或附件超出目标端限制，请缩短内容或压缩图片。',
  'agent-unavailable': '目标会话暂时无法执行任务，请稍后重试。',
  'invalid-response': '服务返回的数据无效，请检查服务版本或联系维护者。',
  'isolation-unavailable': '会话隔离服务未就绪，已暂停发布。请检查宿主版本后重新同步。',
  'capability-missing': '目标端缺少所需的会话能力，请升级被控插件。',
  'mirror-failed': '部分远程数据未能同步，请重试同步。',
  'navigation-unavailable': '工作区导航未就绪，请稍后重新打开。',
  'prompt-uncertain': '消息是否送达尚未确认。请先查看历史，必要时用原请求编号重试。',
  'prompt-rejected': '目标端未接收消息，请核对内容并重新发送。',
  'prompt-delivered': '消息已经提交，不能在本机撤回或修改。',
  'cancel-pending': '正在请求停止，等待目标端确认。',
  'cancel-unconfirmed': '停止尚未确认，任务可能仍在目标电脑运行。',
  'remote-model-readonly': '模型由目标电脑管理，请在目标电脑上切换。',
  'attachment-unavailable': '图片不可用，请重新选择原始图片。',
  'attachment-upload-failed': '图片上传中断，消息尚未发送。',
  'workspace-not-empty': '工作区仍有会话或文件，未执行清理。',
  'workspace-not-inactive': '工作区已重新连接，未执行清理。',
  'workspace-clean-failed': '未能移除工作区，请检查占位目录和注册状态。',
  'forbidden': '只有本机所有者可以执行此操作。',
  'internal': '操作失败，请查看连接诊断并重试。',
  'bad-request': '参数无效，请刷新当前会话后重试。',
  'not-found': '目标端已没有此项，请重新同步。',
  'not-retryable': '消息状态已更新，请先核对会话记录。',
  'desktop-only': '请在目标电脑上核对并处理。',
  'issuer-error': '签发服务未完成请求，请查看诊断中的 HTTP 状态。',
  'access-denied': '访问未获允许，请确认账号和目标电脑的授权状态。',
}))
export const message = (code: string) => messages.get(code) ?? `操作未完成（${code}），请检查连接诊断。`
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
export const timestamp = (value: number) => Number.isFinite(new Date(value).getTime()) ? date.format(value) : '时间未知'

export function useAction(store: ViewStore) {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const run = async (action: () => Promise<unknown>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setFeedback('')
    try {
      const result = await action()
      if (typeof result === 'string') setFeedback(result)
    } catch (failure) {
      setFeedback(message(failure instanceof RemoteFailure ? failure.code : 'network'))
    } finally {
      store.refresh()
      lock.current = false
      setBusy(false)
    }
  }
  return { busy, run, notice: feedback && <p className="twrc-feedback" role="status">{feedback}</p> }
}

export function Confirm({ label, description, action, busy }: { label: string; description: string; action: () => void; busy: boolean }) {
  const [confirm, setConfirm] = useState(false)
  return confirm ? <div className="twrc-confirm">
    <p>{description}</p><div className="twrc-actions">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(false)}>取消</Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { setConfirm(false); action() }}>确认{label}</Button>
    </div>
  </div> : <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirm(true)}>{label}</Button>
}

export function Remaining({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(Date.now()); if (Date.now() >= until) clearInterval(timer) }, 1000)
    return () => clearInterval(timer)
  }, [until])
  const seconds = Math.ceil((until - now) / 1000)
  return <span className="twrc-muted">{seconds > 0 ? `剩余 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '已过期，请重新发起'}</span>
}
