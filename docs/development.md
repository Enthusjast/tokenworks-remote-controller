# 开发与发布

使用 Node 24 和锁定的依赖。`npm ci` 后通过 `npm run check` 检查现有产物。前端或共享契约变化时执行 `npm run build` 更新客户端。`npm run analyze` 查看 esbuild 构成；规范产物上限为 200,000 字节。

更新 SDK 时同时核对 `engines.dsh`、peer 和开发版本，更新主锁与 `npm run lock:legacy` 的旧版锁，运行双版本矩阵。新增端点要保持方法参数名、顺序与契约一致，不用剩余参数替换原型方法；测试实际网关的源码签名回退。

共享协议与 WASM 的来源、工具链、许可及本地兼容差异记录在 `vendor/VENDOR.json`。同步时复核源码提交、本地平台枚举差异、文件清单和摘要，运行 `npm run check:vendor`，不能只更新摘要以消除错误。不要将开发密钥、回调链接和个人目录打包。发布流程及真实验收见 [测试](testing.md)。
