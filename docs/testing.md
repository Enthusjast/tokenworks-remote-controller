# 测试与验收

## 本地

```sh
npm ci
npm run check
npm test
npm run bench
npm run test:matrix
```

`check` 在重新构建之前验证现有客户端、类型与 vendor。`test:matrix` 以锁定的两套 SDK 执行源码测试，并将同一规范构建的 tgz 安装到两个临时消费者中，检查文件内容、公开入口、客户端模块注册及网关签名。`npm run test:pack` 只进行当前 SDK 的安装包验证。

`bench` 使用真实主控 DSH 会话服务、20 个会话各 50 项、100 ms 模拟打开延迟和 100 轮发布/拆除。输出首条、全部同步、拆除、文本帧批次、快速路由和字节数；不是学校网络或渲染耗时。性能验收还应单独在桌面测量 100 ms 往返下的首条可用时间、全部同步时间、界面延迟及持续运行内存。

## 本机回环集成

需要经授权取得两份上游源码，参考版本：TokenWorks `9a1ef10d2ec70aed3ebd4a93ae457e70c9235e6d` 和 tokenworks-mobile `8a364c0e85528a8ab44caa7988471000d43fad8c`。参考桥接声明 Node.js `>=24.22.1`。运行时需能通过 npm 安装中继锁文件指定的依赖。`TOKENWORKS_LEGACY_BRIDGE` 在这里指只接受移动平台的原版桥接，它同样必须支持安全通道 v2。

```sh
TOKENWORKS_MOBILE=/path/to/tokenworks-mobile \
TOKENWORKS_LEGACY_BRIDGE=/path/to/tokenworks/edition/plugins/tokenworks-remote \
npm run test:integration
```

脚本在临时目录编译中继，复制原版桥接作为旧版对照。在未指定 `TOKENWORKS_BRIDGE` 时，另一份临时副本只为配对和 hello 的平台枚举加入 `desktop`。这用于验证协议兼容性，不是已发布的新版被控插件。要验证正式升级的桥接，令 `TOKENWORKS_BRIDGE` 指向其独立目录。所有检出均保持只读；脚本不读学校账号，不启动生产服务。测试使用原生主控 DSH 会话服务、真实本地中继、开发签发方、目标插件的测试装置和目标端测试 DSH。两端的系统钥匙串与桌面界面不在覆盖范围内。

## 真机发布条件

在两台独立桌面、不同网络、学校批准的登记下确认：登录和换号、配对拒绝与同意、消息与图片、模型、审批竞答、提问、任务中断线续传、停止、目标吊销、卸载后本机功能，以及手机原有能力。用两个目标确认同时连接时不会串台。验证账号隔离、实际浏览器和系统钥匙串，特别是凭据服务不可用时的拒绝行为。回环测试不能代替此步骤。
