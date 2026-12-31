# 多站点 Web 基础设施平台

这份独立示例从一个包含九个应用的平台中提取了共享基础设施。公开版有三个入口，分别是导航与身份认证、分布式系统课程、钢琴键位练习。课程和练习都是专为演示编写的内容。

## 五分钟体验

使用 Node.js 24.10 或更新的 24.x 版本，运行 `npm ci --ignore-scripts` 和 `npm start`，用 Chromium 打开 [本地首页](http://localhost:4177/)。

1. 选 **Explore as Guest** 进入课程。答对第一题，刷新页面，观察当前进度。
2. 点 **Preload Files**，完成后点 **Check Again**，观察第二次复用了多少文件。
3. 用独立浏览器配置注册首个 Passkey，成为演示所有者。进入两个应用，无需再次登录。
4. 通过 **Invite a Reader** 邀请另一个浏览器配置。访客只能进入课程。所有者撤权后，访客重新检查缓存，观察访问结果。

想避免在自己的密码管理器里生成凭据，可以直接使用虚拟认证器。停止正在运行的演示，执行 `npx playwright install --only-shell chromium` 和 `npm run check`。

## 从哪段源码看起

- [跨站授权](../services/identity/exchange.mjs)展示一次性授权码如何绑定目标站点和浏览器发起的请求。
- [同步客户端](../packages/browser-core/sync.mjs)展示旧版本写入被拒绝后，如何比较本地和服务端进度。
- [构建入口](../packages/web-platform/build.mjs)解析资源依赖、生成版本化地址，保留构建缓存。
- [缓存测试](../tests/browser.mjs)先破坏一个文件再验证增量补齐，最后撤销访客权限。

公开版仅供本地运行。服务器重启后清空演示账户，浏览器可能保留通行密钥及缓存。已交付到浏览器的内容无法靠撤权收回。架构取舍和复现实验分别见 [设计说明](architecture.md) 与 [验证步骤](experiments.md)。
