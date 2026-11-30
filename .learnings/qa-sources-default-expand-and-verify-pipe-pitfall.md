# QA 来源折叠导致"没展示参考文章"误报 + 部署验证管道坑 (2026-11-12)

**症状**: 用户问"新手做副业可以怎么开始？"，回答正常但用户说"没有展示参考文章"。

**排查三层证据链**（全部正常 → 判定为感知问题而非功能 bug）:
1. 服务端 `data/memory/trace/qa/*.jsonl` sources 字段 = 12 篇（候选层没丢）
2. SSE 重放有 sources 事件（传输层没丢）
3. headless playwright 复现：toggle + 12 条 source-item 都渲染（前端没丢）

**为什么用户没感知**: 来源折叠按钮 `▸ 查看来源 (N篇)` 在 1200+ 字长答案**气泡底部**（12px 次要色、默认折叠），要滚动才看到；且答案开头"知识库里没有一篇专门讲 X 的通盘指南"读起来像"没找到"。

**修法**: qa.html 两条渲染路径（buildMessageHtml 历史路径 / updateAssistantBubble 流式路径）来源区默认展开（`sources-list open` + `▾` 图标），onclick 本就可逆无需改。

**模式教训**:
- "没展示 X"类报告先三层对账（服务端记录 → 传输事件 → 前端 DOM），三层都通则几乎可以断定是 UX 感知问题（折叠/视口外/话术误导），别再翻代码找 phantom bug
- UI 折叠默认值是可见性决策：用户预期"答案+来源"一体呈现时，默认折叠 = 隐性丢失
- **macOS 部署验证坑**: `curl -s URL | grep -c 'pattern'` 返回 0 但文件其实已更新（管道层怪癖）。验证服务器内容用 `curl -o file && md5` 对哈希，别用管道 grep
- **SPA 内存滞留**: 部署后用户已打开的页面跑的还是旧 JS——两次"没生效"报告都是这个原因。前端改动部署完必须让用户强刷（Cmd+Shift+R），`no-store` 只挡磁盘缓存挡不住内存里的页面。验证时也要覆盖"刷新后历史重渲染"路径（localStorage 里的 sources 重新 buildMessageHtml）
- **手机端 = WebKit，但别急着归罪引擎**（2026-11-12 续篇）：用户报告"桌面有来源、手机没有"，Playwright WebKit 复现 FAIL 一度以为是 WebKit 专属 bug。实际根因是**探针读数太早的测量假象**：qa.html 的落盘 save 是 300ms 防抖（`saveConversations`→`_doSave`），流式末尾还有 `paintStream(true)` 最终 flush——探针在 sendBtn 解禁瞬间就读 DOM/localStorage，必然看到" assistant 未落盘 + 来源未渲染"；而插桩（defineProperty/push 陷阱）给事件循环加了延迟，flush 恰好完成 → "修好了"（海森堡 bug 式假象）。修正时序（等 1.5s）后 WebKit 3/3 PASS。教训：验证防抖/异步 flush 的状态必须等过防抖窗口+余量，且插桩会改变时序不能当对照组
- **手机端"强刷"≠桌面强刷**：iOS Safari 从后台恢复标签页走 bfcache 不发网络请求，下拉刷新也不一定绕过内存页面。让用户**彻底关掉标签页再重开**（或设置里清网站数据），才是真正的"拿到新版"
