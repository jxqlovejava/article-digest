# tweet-disgest

X/Twitter 推文收藏归档服务。通过 FxTwitter API + Jina AI 抓取推文内容，生成自托管 HTML 页面。

## 部署

- **服务器**: ubuntu@124.220.236.129
- **SSH 密钥**: ~/Documents/hermes.pem
- **部署方式**: Docker Compose（node:20-alpine）
- **端口**: 3000
- **代理**: mihomo `allow-lan: true`，Docker 通过 `host.docker.internal:7890` 访问
- **镜像源**: `https://docker.1panel.live`（Docker Hub 国内不通）

### 架构

```
用户 → nginx(:3000, tweet-nginx) → tweet-app(:3000)
                                     └→ 视频/图片: 下载→上传腾讯云 COS→删本地, HTML 写 COS URL
```

docker-compose 管理双容器：nginx（反向代理 + gzip）→ app（Express）。同一网络，nginx 重启 < 1s，app 重启 < 3s。

### 腾讯云 COS（视频/图床）

- **桶**: `articledigest-media-1417160461`（副号 1417160461，2026-12-14 迁入），地域 `ap-shanghai`（与 CVM 同地域，上传走内网免费），单 AZ
- **旧桶全量迁移（2027-01-02 完成）**: 旧主号桶 `articlevideo-1316871392`（93.41 GiB / 29,655 对象）已通过跨账号服务端复制（`putObjectCopy`）全部迁入新桶，CRC64+长度 100% 校验通过（239 个同名 key 保留新桶版本，其中 17 个为更新头像），存量 HTML（4,075 篇 / 29,881 处）与 `meta.json`（4,003 处）里的旧域名已全部原子替换为新域名。替换前备份与迁移脚本在服务器 `/home/ubuntu/cos-mig/`（`backup/meta.json.before`、`backup/articles-html-before.tar.gz`）。`.bak-*` / `.orig.md` 备份文件仍含旧域名，属正常；旧桶全部 29,655 个对象已于 2027-01-02 经用户确认后清空（删前逐个 `headObject` 确认新桶存在，删后 0 对象、0 未完成分片，不再产生存储费；空桶 `articlevideo-1316871392` 保留未注销）
- **访问凭证**: 子账号 `articledigest-bot`（QcloudCOSDataFullControl），密钥只存服务器 `.env`；主账号密钥未创建
- **资源包**: 500GB 标准存储容量包（中国大陆通用，2026-12-14 ~ 2027-12-14），上海地域可抵扣
- **权限**: 公有读私有写；对象标签 `type=video` / `type=image`
- **封装**: `src/services/cos.ts`（`isCosEnabled()` 未配置时整体降级本地存储）
- **环境变量**（服务器 `.env`，不进 git）: `COS_SECRET_ID/COS_SECRET_KEY/COS_BUCKET/COS_REGION/COS_BASE_URL/COS_TAG_VIDEO/COS_TAG_IMAGE`
- **保存流程**: 下载到本地 → `tryUploadMediaToCos()` 上传并删本地 → `localImagePaths/localVideoPaths` 写 COS URL；上传失败回退本地相对路径
- **历史迁移**: `docker exec <app容器> npm run migrate:cos`（可重跑，已存在跳过；不删本地文件，验证后手动 `rm -rf data/videos/* data/images/*`）
- **视频修复**: `docker exec <app容器> npm run repair:videos`（修复下载失败回退成 video.twimg.com 的文章；下载支持 60s 无活动超时 + Range 断点续传 5 轮重试）
  - **单篇修复**: `docker exec -e ONLY=<文件名子串> <app容器> node -r ts-node/register/transpile-only scripts/repair-twitter-videos.ts`——不加 ONLY 是**全量扫描**（每篇视频可能几百 MB，先确认磁盘）
  - **MAX_MB=<n>**: repair 只归档 ≤n MB 的视频，大条跳过不替换；剩下的交给 `scripts/degrade-oversized-videos.ts`（`--dry-run` 可先看）换成「点开原推观看」的跳转盒。**别把 1GB 级录屏灌 COS**（按量存储+下行流量），2026-12-03 那批 23 条里 12 条 >300MB、合计 8.75GB
  - **存量的 `.bak-repair` / `.bak-degrade` 备份**与 HTML 同目录（`data/articles/`），验证渲染无误后可清；单篇文章回滚直接 `cp x.html.bak-degrade x.html`——**必须 `sudo` 或在容器里跑**：容器写出的 HTML 属 root，host 上 ubuntu 用户 `cp` 覆盖会 Permission denied（踩过：14 篇只回滚成功 3 篇，剩下 11 篇静默留着旧文案，靠 `grep -l 旧文案` 才发现）
  - **改脚本后必须 `docker cp` 进容器**：`scripts/` 不在 volume 里（只挂了 `data/`），scp 到 `/home/ubuntu/tweet-disgest/scripts/` 对运行中的容器无效，`docker exec` 跑的是镜像里烘焙的旧副本（踩过：传了 ONLY 仍全量跑）
  - **失败根因多为代理瞬时故障**：`Client network socket disconnected before secure TLS connection was established` = mihomo 当时选中的节点挂了；5 轮重试都在同一秒内选中同一个死节点等于没重试。诊断：`curl -s localhost:9090/proxies | jq`（看 now/history）+ `curl 'localhost:9090/proxies/<节点>/delay'`。**注意 `downloadFile` 只打印最后一次错误**（direct 兜底的报错），代理侧的真实报错被吞了
  - **保存期不再留死播放器**：`renderTweetHtml()` 两处（`[VIDEO:N]` 替换 + 尾部补挂未引用媒体）遇到 `localVideoPaths[i] === allVideoUrls[i]` 且是 twimg 的下载失败件，输出 `videoFallbackBoxHtml(tweet.url, …)` 跳转盒（全内联样式，亮/暗色都可读）而不是 `<video src=twimg>`——以前用户只看到一个打不开的黑框，误以为「文章没视频」。单测 `src/services/video-fallback.test.ts`
- **视频清晰度**: FxTwitter 的 url 已是最高码率 MP4 档；更高质量只在 HLS(m3u8) 里，需 ffmpeg，未实现
- **注意**: `package.json` 新增依赖后必须重建 `tweet-base`（`docker build -f Dockerfile.base -t tweet-base:latest .`，apt/pip 层有缓存只跑 npm install）；COS ACL 修改生效有几秒延迟

### 标题清洗（markdown 标记 / 列表一致性）

- **`#` 前缀 bug**: LLM 翻译标题时输出 `# 第一性原理...`（markdown 标题标记），`translateArticleContent` 用 `titleTrans.text.split('\n')[0]` 直接取 → 标题带 `#`。修法: `normalizeTitle()`（textDecode.ts）剥 `^#{1,6}[ \t]+`/`> `/`- `，只剥**带空格的**（`#突破` 这种 hashtag 不剥），应用到翻译标题/保存 meta 标题/渲染 h1/索引显示四处
- **列表/详情标题不一致**: 异步翻译更新文章标题后，首页嵌入快照仍是旧标题（用户看到"列表英文、点进去中文"）。修法: 客户端初始化时 `fetch('/api/articles?offset=0')` 拉最新第一页合入重渲染；服务端翻译后 `rebuildIndex()` 已同步
- **存量修复**: `scripts/fix-markdown-titles.ts` 扫描 meta 标题剥 markdown 标记（注意正则要 `# ` 带空格，别误剥 hashtag——已踩坑恢复过 4 篇）

### 自动翻译（非中文 → 中文）

- **检测**: `translate.ts isNonChinese()` 泛语种——假名(日)/谚文(韩)/拉丁字母主导且汉字 <20% 即非中文（`nonHan < 6` 不翻，防短行误判；短段落也会翻，别再调高阈值）。**计数前先 NFKC 归一化**：X 用户爱用花式 Unicode（𝗘𝘃𝗲𝗿𝘆𝘁𝗵𝗶𝗻𝗴 数学粗体 U+1D400-1D7FF/全角字母），不落 latin 计数 -> 全花式英文被误判"中文"跳过翻译（Axel_bitblaze69 标题+正文块都漏翻）；中文里个别花式字符（𝕏 logo）不受影响
- **花体输入直接喂 LLM 不可靠**: 输出会保留花体样式、短标题甚至触发提示词结构回显（整段【原文】…【初翻】…【评审意见】…当译文返回）。修法: `translateMarkdown()` 入口 `text.normalize('NFKC')` 后再翻（译文普通字体，原文 `.orig.md` 备份保留）+ `SCAFFOLD_RE` 校验 draft/revise 输出含脚手架标记即回退
- **多遍流水线**（学 baoyu-translate refined 模式）: 初翻(draft)→评审(critique,只诊断)→精修(revise)；评审输出「无问题」则跳过硬修；任一步失败回退上一稿/原文。**强制思考模型（如 k3.2-flash）只跑初翻单遍**（draft maxTokens 8192，跳 analysis/critique/revise，防推理 token 撞顶三连重试——实测单批 critique 三次烧 3.2 万 output token/4.5 分钟，单遍初翻 ~25s/批）。**初翻短路**: draft 为空白直接判 `failed`、剥标记后与原文一致直接判 `unchanged`，跳过 critique/revise 不白烧 token；批量循环（`translateMarkdown` 批次、renderer 正文批次与标题调用）中途 `isLlmEnabled()` 变 false（如 402 熔断）立即停止剩余批次。Prompt 在 `prompts/translate/*.md`（提示词即代码，改完重跑生效）
- **术语表**: `data/glossary.json`——命中注入（只注入本文出现的条目），**手编不会被覆盖**；改术语后重跑单篇 `ONLY=<file> npm run translate:foreign`
- **双语推文标题漏翻**: 「中文引子+外文原文（以下是原文:…）」汉字占比 >20% 被 `isNonChinese` 判"中文文章"，正文单一门控使保存触发/补偿扫描全跳过，标题永远英文（jexchan_2122499763778335098）。修法: `translateArticleContent` 正文/标题解耦双检测，标题非中文走 title-only 路径（只翻 h1/<title>/meta.title+FTS 回写，不动 contentKey/摘要/术语）；`saveTweetInternal` 触发条件加 `|| isNonChinese(metaEntry.title)`；`scanUntranslatedArticles` 加标题兜底（wechat 排除）。标题译文**必须含汉字才接受**，纯外文品牌名标题 LLM 原样返回时记 `meta.titleTranslateAttemptedAt` 24h 冷却，防不可译标题每轮扫描空烧 LLM
- **新文章**: `saveTweet` 渲染前 `translateMarkdown()`，原文备份 `data/articles/<base>.orig.md`
- **hidden 内嵌子文章零翻译成本**: 多引用产生的 `hidden` 子文章仅作本地详情页；保存触发、`translateArticleContent` 直调最终防线、30 分钟补偿扫描，以及 `translate:foreign` / `translate:es` 两个批量脚本都跳过，标题也不翻译。回归测试 `translation-dedup.test.ts` / `translation-scripts.test.ts`
- **重复翻译成本控制**: 同一文件 in-flight Promise 去重；`TranslationResult` 区分 `translated/unchanged/failed`，unchanged 和请求失败都不再立即追加一轮正文请求（仅请求成功但编号解析漂移允许重试一次）；meta 持久化原文 SHA-256 fingerprint + 最后状态 + 连续失败次数，内容变化立即重试，no-change/success 冷却 24h，失败按 5 分钟 → 30 分钟 → 2 小时 → 24 小时退避，**连续失败 5 次（`TRANSLATION_MAX_FAILURES`）对同一 fingerprint 永久停试**（`shouldRetryFailedAttempt`，原文 fingerprint 变化立即恢复重试）。30 分钟补偿扫描每轮最多 4 篇真实 attempt，冷却/停试/隐藏候选不占额度。LLM 非流式/SSE usage 写 `data/llm-usage.jsonl`（`source` 必填且运行时非空校验，绝不写 `'unknown'`）；402 余额不足全局熔断 24h
- **存量**: `docker exec <app容器> npm run translate:foreign`（HTML block 层翻译，`.bak-trans` 备份，meta/FTS 同步，可断点重跑，3 并发）
- **陷阱**: 输入无编号时 LLM 会自发给输出加【1】标记——`stripMarker` 统一剥除，改动翻译输出格式时注意回归
- **译文 markdown 残留**: LLM 对 HTML 块级翻译输出会自发加 `**关键词**` 加粗/花体 Unicode（𝗴𝗶𝘁𝗵𝘂𝗯 数学粗体），回填 HTML 文本节点后字面星号、花体原样显示（单篇最多 28 处）。修法: renderer.ts / translate-foreign-articles.ts 两块回填路径在 `enc()/encodeEntities` 后先 `markdownInlineToHtml`（`**`→`<strong>`、`~~`→`<del>`；单 `*` 斜体/glob `**/` 不碰，两侧紧邻 `/` 或 `\` 的成对星号跳过）+ `normalizeStylizedText`（数学花体/全角字母数字→NFKC ASCII，全角标点保留）；`joinSegs`/`segs.map` 原样拼回 `seg.trans` 不二次转义。标题侧 `normalizeTitle` 剥 `**` 对。prompt 侧 draft.md 加"原文没有的标记不得新增"。存量修复 `scripts/repair-markdown-residue.ts`（容器内 `node -r ts-node/register/transpile-only`，幂等，`.bak-mdres` 备份，只动含 CJK 的文本节点防误伤教程类字面 `**`）；跑完需容器内调一次 `rebuildIndex()` 让剥 `**` 的标题进索引页。**坑**: 注释文本别写 `**/~~` 这类序列——`*/` 会提前终止块注释导致 tsc 解析错误
- **部署**: `prompts/` 目录必须随 `src/ scripts/ public/` 一起 scp（Dockerfile 已 COPY）

### X 书签/点赞同步（每 5 分钟轮询）

- **同步逻辑**: server.ts `syncLoop`，`fetchBookmarks(100,10)` + `fetchLikes(10)` 合并去重，跳过已知/blocked，逐条 `fetchTweet`+`saveTweet`
- **卡死根因**: 单条推文保存卡住（大视频经代理慢速涓流，60s 无数据超时被持续重置但不完成）→ `syncing` 永远 true → **之后所有同步全漏**。修法: 每条 `withTimeout(fetchTweet,60s)+withTimeout(saveTweet,120s)`，超时只跳过该条;`downloadOnce` 加 5min 总时长硬上限(涓流也顶不住,外层 Range 续传下一轮接着下)
- **thumbnail_url 是对象**: fxTwitter 偶尔把视频封面返回成 `{original_img_url,...}` 对象 → `escapeHtml` 收到对象崩 `text.replace is not a function`(整篇保存失败)。修法: fetcher `toThumbnailUrl()` 兼容字符串/对象 + renderer `escapeHtml` 防御性 String() 强转
- **验证**: 缺漏书签修复后自动归档(每次 5min 轮询重试,超时跳过不阻塞)
- **书签全漏先查代理链路，不是代码**: `fetchBookmarks`/`fetchLikes` 每轮全报 `Client network socket disconnected`/`ECONNRESET` → mihomo 节点/订阅失效。诊断三连: ①`curl -x 127.0.0.1:7890 -o /dev/null -w '%{http_code}' https://x.com`(000/35=挂) ②`curl :9090/group/🚀%20Auto/delay`(全超时=节点全死) ③`journalctl -u mihomo | grep Provider`(pull error EOF=订阅域名失效/CF 验证页)。**换订阅**: `sed -i 's#<旧订阅URL>#<新>#' config.yaml` + `curl -X PUT :9090/configs -d '{"path":"...config.yaml"}'` 热重载；**时效短的订阅链接拿到立即执行**；恢复后 5min 轮询自动补最新 100 条书签
- **隐藏子文章不算已同步**: 主推文里引用/嵌入的推文会存成 `hidden` 子文章（不进索引/列表）。旧 `knownUrls` 把 hidden 也算"已知" → 用户后来真点赞/收藏同一篇时同步直接跳过，永远恢复不了可见。修法: server.ts 两处（`/api/sync-bookmarks` + `syncLoop`）`knownUrls` 只取 `!m.hidden`；`fetchLikes(10)` → `fetchLikes(100)`（10 条窗口太窄，点赞稍多就捞不到）；renderer.ts `saveTweetInternal` 的 hidden 写 `hidden || undefined`——**不再继承 `existing.hidden`**，顶层保存即用户主动收藏必须恢复可见（只有 auto-archive 嵌入子文章显式传 `hidden=true` 才保持隐藏）
- **验证**: `src/services/sync-visibility.test.ts`（起真 Express + stub fetcher/LLM，断言 `added=1`、meta `!hidden`、进可见列表、FTS 可搜）

### 作者评论区内容合并（正文未完结 → 合并作者自回帖）

- **触发**: 主推文正文「明显未完结」(引子/预告/列 N 条只写部分)时,自动抓作者在评论区的自回帖并入正文,合成一篇
- **判断**: LLM 读正文判完整性,`prompts/comments/detect-incomplete.md`;只有未完结才抓(省掉每篇都抓评论的延迟);完结推文直接跳过
- **抓取**: 已认证 GraphQL `TweetDetail`(`iFEr5AcP121Og4wx9Yqo3w/TweetDetail`)会话线程;过滤作者本人——回复推文的 `core.user_results.result.core.screen_name` 与主推文作者比对(**legacy 里没有 screen_name**);bounded 分页 ≤3 页
- **补齐**: GraphQL `full_text` 会把某些回复截断(实测截在序号"❼"处,丢规则正文)——每条自回帖再用 FxTwitter 单推接口取完整文本,取更长者
- **过滤**: `prompts/comments/filter-replies.md` 只保留「文章正文延续」评论,丢闲聊/广告(推广贴);LLM 判定异常时保守全保留
- **合并**: **直接拼进正文**(`\n\n` 分隔,无标题无引用标记)——读起来像一篇连续文章;评论媒体 [IMG:N]/[VIDEO:N] 重索引入主媒体数组
- **降级**: 无 X_AUTH_TOKEN / LLM 不可用 / 抓取失败 → 跳过,绝不阻塞归档
- **接入点**: `fetchTweet()` FxTwitter 成功路径返回前调 `maybeMergeAuthorComments()`(fetcher.ts)
- **坑**: LLM 会把过滤条目标记返回成 `"[1]"` 字符串而非数字 `1`——`toIndex` 剥 `[]` 再解析,否则过滤会清空全部

### 微信文章媒体嵌入（video_iframe / mp-common-videosnap）

- **问题**: 微信文章里的 `video_iframe`（文章视频）和 `<mp-common-videosnap>`（视频号）元素靠公众号页面 JS 初始化——`video_iframe` 只有 `data-src` 无 `src`，`mp-common-videosnap` 是自定义元素。脱离 mp.weixin.qq.com 渲染全空白
- **根因确认**: readtemplate 播放页独立加载不初始化（无会话上下文）；`mp/videoplayer` 接口要会话 cookie（`no session`）；视频号 `data-url` 裸请求 400
- **关键发现**: **微信文章的 MP4 真实地址就嵌在文章 HTML 的 `video_page_infos` 里**（每个 `video_id` 对应 `mp_video_trans_info` 多清晰度数组，带 `dis_k/dis_t/auth_key` 签名）。服务端解析文章 HTML 即可拿到，**不需要浏览器**！签名有效期短，抓取后必须立即下载
- **修复（fetcher.ts fetchWechatArticle）**:
  - `parseWechatVideoInfos()` 解析 `video_page_infos` → vid→最佳清晰度 MP4
  - `video_iframe` 有 MP4 → `[VIDEO:N]` 标记，走 saveTweet 下载→COS，renderer 输出内嵌 `<video controls poster=封面>`（**与推特视频完全一致**）
  - `video_iframe` 无 MP4（解析失败/视频删除）→ 回退封面跳转盒 `.wechat-video-box`（封面进 `photos[]` 走 COS；**必须服务端下载封面，浏览器跨域被 mmbiz 缩到 140×140**）
  - `<mp-common-videosnap>` → 信息卡 `.wechat-videosnap-card`：头像(wx.qlogo.cn 热链可正常跨域)+名称+说明+类型徽标
  - renderer `[VIDEO:N]` 下载失败（localVideoPaths 仍为 mpvideo 远程 URL 会过期）→ 自动回退封面跳转盒
- **存量迁移**: `scripts/migrate-wechat-videos.ts`（容器内 `node -r ts-node/register/transpile-only`，npx ts-node 会 MODULE_NOT_FOUND）。迁移=嵌入替换+封面升级 COS+注入 CSS（文章页 CSS 内嵌在 HTML，只改标记不够）+**存量封面盒重抓文章解析 MP4 下载→COS 升级为内嵌视频**。`fetchPage` 需剥离跟踪参数+多 UA 重试+识别验证页(真实页 >100KB)
- **CSS 记忆点**: `.wechat-video-box`/`.wechat-videosnap-card` 只在 `renderTweetHtml()` 的 style 块（索引页无文章正文样式）
- **已知残留**: 少数微信文章普通图片仍热链 mmbiz（保存时下载失败的 fallback），非空视频问题，不处理

### 微信图片消息（小绿书 / 图片轮播帖）

- **特征**: 无 `js_content`/`rich_media_content` 富文本、无 `var msg_title`/`var nickname`——元数据和正文全在 `window.cgiDataNew = {...}` JS 对象里：`nick_name`(作者)/`round_head_img`(头像)/`desc`(文案，`\x0a` 转义换行)/`picture_page_info_list`(轮播图数组)。标题靠 og:title fallback 也能拿到
- **图片提取**: 主图 `cdn_url` 后紧跟 `width:`；`watermark_info`/`share_cover` 里也有 cdn_url 但后跟其他字段——用 `cdn_url:\s*'(...)',\s*width:` 严格匹配排除（宽匹配会多抓一倍水印/分享图）
- **修法**(fetcher.ts fetchWechatArticle): 无 js_content 且 cgiData 含 `picture_page_info_list` → desc 拼 `<p>` + 图拼 `<img data-src>` 走既有 `[IMG:N]`→下载→COS 管线；author 增加 cgiDataNew `nick_name:` fallback
- **og:article:author 空匹配坑**: 新模板该 meta 是 `content=""`，`[^"]*` 会匹配到空串 → author 落空成「微信公众号」。空匹配必须视为未命中继续走 fallback
- **author 最终 fallback: mp-common-profile 卡片**: 新模板可能连 `var nickname` 都没有，全链路落空成「微信公众号」（2026-08 发现 32 篇存量全是）。正文 `<mp-common-profile data-nickname data-id>` 的 data-id 就是公众号 biz，取与页面 `var biz` **一致**的卡片区昵称——防把文中推荐别人公众号的卡片当作者；页面无 var biz 时取第一张卡
- **重存改名坑**: fileName = `作者_<id>.html`，作者修正后重存会生成**新文件**而非原地更新（saveTweetInternal 的按 URL 复用有 `startsWith(baseName+'_')` 门），旧文件要手动 `/api/delete`——**id 必须带 .html 后缀**（直接当文件名用），且 delete 会把 tweetUrl 加 blocked（新条目已存在，无影响）
- **空正文防御**: 正文+图片+视频全空 → fetchWechatArticle 直接抛错（/api/archive 返回 500 用户可见），不再静默存空文章（历史教训：空文章存进索引用户以为"没抓到"，排查要翻 meta 才发现正文为空）

### 微信排版清洗（秀米嵌套 section 挤压正文 + mdnice 层次保留）

- **根因**: 秀米等编辑器把 `<section style="padding: 0px 16px">` **逐级嵌套**（实测单篇 453 个 section、最深 65 层、44 层带 16px 横向 padding），脱离微信 CSS 后文本被逐层挤压——段落渲染宽度从 286px 一路掉到 66px（越是文章尾部越窄）。历史 bug：a16z 文（wechat_uH1EcZK4xzYyu6vUpf7OPA）
- **修法**: `sanitizeWechatLayout()`（fetcher.ts，export，存量脚本复用）在 `transformWechatCodeBlocks` **之后**跑（新式代码块靠 section style 识别，顺序不能反）：① 删零宽占位 svg（`viewbox="0 0 1 1"`，秀米垂直节奏占位——**剥样式后会显成 300×150 灰盒**，必须整个删）② 删 `<mp-common-profile>` 关注卡片（自定义元素脱离微信环境渲染为空白块）③ `section/div/p` 的 style **白名单化**（2026-09-16 从"剥整条"改来）：只保留 `display:none`（微信藏模板噪音）、`text-align:center/right`、`margin-top/bottom`(≤60px，纵 shorthand 也解析)；其余全剥——挤压的病根是横向 padding/margin 和固定 px width，不是纵 margin
- **mdnice 精致排版保留**（同批修，图灵 Agent 评测文 `gZKWRqznB8sNBFf69fBIvw` 全 hierarchy 被抹平的教训）:
  - **h1-h4 不再无条件→p**: mdnice 标题(`data-tool="mdnice编辑器"`)或「≤40 字且无句读符号」保留为 h2-h4(h1 降 h2 防撞大标题)；包大段正文的才转 p。渲染器本来就有 h2/h3 样式，降级成 p 会把长文标题层次全抹掉
  - **背景色语义抢救**: `markWechatHighlightsAndBoxes()` 必须在全局剥 background **之前**跑——饱和黄/橙底 span(r>180,g>140,b<120)→`wx-hl` class(渲染端亮 rgba(255,200,0,.30)/暗 .22，文字色 inherit)；浅色底 section/div/p(亮度∈(0.85,0.97) 或 rgba 微透明 tint)→`wx-box` class(渲染端 `var(--accent-bg)`+padding+圆角)。**纯白底(>0.97)不标**——有些是整篇 wrapper，标了全文变一个大灰盒；透明 a=0/transparent 也不算
  - **容器限宽装饰图**: `computeWechatContainerWidths()` 单次扫描维护 section/div width 栈，img 自身无 px 宽度时取最近祖先 px 宽(≤680 才认，同样过 data-w 防上采样)——星标 GIF 容器 50px/自然宽 500px，不兜底会放大 10 倍
  - **垃圾属性清洗**: `stripWechatJunkAttrs()` 删 `mpa-font-style/data-mpa-action-id/data-pm-slice/leaf/nodeleaf/textstyle/data-tool/data-source` 等(HTML 瘦身约 30%)，**必须在 transformWechatCodeBlocks 之后**(代码块识别靠 `<span leaf="">`)；`markWechatTocList()` 给「本文目录」后第一个 ul 加 `wx-toc`(渲染端 0.88em 弱化)
- **span/a 不剥**: 实测其内联样式无布局属性，是下划线/加粗等文本级强调
- **存量修复**: `scripts/repair-wechat-layout.ts`（容器内 `node -r ts-node/register/transpile-only`，只处理 article-content 区域，`.bak-layout` 备份，幂等；渲染模板边界 `<div class="article-content">`/`<div class="article-footer">`，闭合 div 取 footer 前最后一个）。**注意**: 高亮/底盒/容器限宽的信息只在原文 HTML 里，存量文章本地恢复不了，只能重抓（同 repair-wechat-img-width 的教训）

### 微信代码块处理（新式标题栏 / 旧式 pre）

- **新式代码块**（`<section style="margin:0 0 20px;border-radius:8px;overflow:hidden">` 三点窗口标题栏 + 语言标签）: 脱离公众号页面标题栏很突兀。`transformWechatCodeBlocks()` 去掉标题栏、提取语言标签、拼接 `<p><span leaf>` 拆行的代码、`formatWechatCode()` 轻量格式化（JSON 用 `JSON.stringify(obj,null,2)` 美化,其余行尾/空行归一,不引入 prettier）、`hljs.highlight` 高亮 → `<pre><code class="hljs language-xxx">`
- **旧式代码块**（`<pre class="language-xxx"><code>` 由 `normalizeWechatCodeSnippets` 产出）: 无 hljs token。`highlightLegacyWechatCodeBlocks()` 补高亮
- **中文 prompt 保护**: **微信语言标签常标错**（中文 prompt 被标成 css/其它）。代码含中日韩字符(疑似散文)一律不高亮 → `language-plaintext` 纯文本,避免误染一堆无关 token。`highlightAuto` 也不可靠(python→isbl、bash→stylus),别用它
- **改提示词/高亮后回归**: 输入含 `<`/`&` 的代码 hljs 会自动转义,注意 `&amp;` 双转义

### 飞书文档抓取（Feishu/Lark，webpage 源）

- **两种 SSR 布局**: 旧 `<div id="docx">` + 新 `wiki-ssr-content-box`/`root-render-unit-container`（`extractFeishuDocx` 都取平衡 div，strip script/style）。新布局内容在第二个 content-box（第一个是 183B CSS 壳）；`root-render-unit-container` 更干净但可能漏图，用 content-box
- **泛化标题**: Feishu `<title>`/Jina `Title:` 常退化成 "Docs" → `isGenericDocTitle` 命中后回退到正文首个 h1（jina-md 和 HTML 两个路径都处理）
- **签名图**: `internal-api-drive-stream.feishu.cn/...stream/download/` 是 auth 签名 URL（401），`isUsableImageUrl` 直接拒绝（否则破图）
- **附件型文档空壳防御**: 飞书「图片版/附件」文档的图存在 wiki 空间 drive(非公开,401),Jina 只抓回 `![](data:image/svg+xml;base64...)` 占位符或 `blob:` URL + 「Unable to print/附件不支持打印」噪音。修法: `cleanWebpageMarkdown` 剥 `data:`/`blob:` 图片 markdown(extractMarkdownImages 只匹配 https?://,不剥会留字面破图) + feishuNoise 加「附件不支持打印/N words/NaN 字」 + `fetchWebPage` 终点 `isHollowWebpageContent()`(有效文本 <120 字且 0 可用图 → 抛错,/api/archive 返回 500,不静默存空文章——历史 bug: waytoagi HzDTwHTekiUecpk99dMcAj0Dndd 存成 41 字空壳)
- **空头像**: `s3-imfile.feishucdn.com/static-resource/` + `cut_type=default-face` 是飞书 UI 占位/头像（640×640 全透明 PNG，配 `user 6116` 编辑者信息），`isChromeImageUrl` 拒绝——否则文章开头出现大空图
- **ID 碰撞**: `generateWebPageId` 以前截断 base64 到 24 字符——同空间飞书 URL 前缀相同 → 新文档覆盖旧文档。已改完整 base64（唯一）；`saveTweetInternal` 按 `tweetUrl` 复用已有 fileName（重存更新同篇、迁移旧截断 id）
- **截断 URL 双检**: Jina 把飞书原文链接显示文本截断成 `.../status/20921...` → auto-archive（renderer.ts）和 hide-referenced 链接替换（renderer.ts）都加 `after 是 .…\w- 则跳过` 防护，否则假短 id + 真长 id 都被检测 → 存两个隐藏子文章而非内联合并；URL 已是 markdown 链接目标（前面是 `(`）时不再包裹 `[@user/status/id](url)`，避免 href 双重包裹
- **内容区**: sidebar("Ask Wiki")/breadcrumb/评论区在内容容器外，自然排除；直接 HTML 是登录壳(空 title)，内容只能靠 Jina HTML
- **破图根因**: `parseHtmlPayload` 的 `src=` harvest regex 会把 `<script src>` 遥测 JS（`lf3-short.ibytedapm.com/...browser.cn.js`）当图片。**修法**: harvest 前 strip `script/style/link/iframe` + `isUsableImageUrl` 拒绝 `.js/.css/.woff2/.map` 等 + `pushPhoto` decode `&amp;`。`preprocessHtmlForMarkdown` 本身已 strip script，但 harvest regex 扫的是原始 rawHtml
- **代码块**: Feishu 是 `<div class="block docx-code-block">` + `code-line-wrapper`（无 `<pre><code>`）。`transformFeishuCodeBlocks` 在 `preprocessHtmlForMarkdown` 里把它转成 `<pre><code class="hljs language-xxx">`（语言取 header 按钮 label，映射 `FEISHU_LANG_MAP`；未知/含中文 → plaintext 保守不高亮）。否则 "代码块/Plain Text Copy" 文案泄漏 + `#` 注释被 marked 渲染成 `<h1>`
- **列表**: `order orderUnedit`(数字) 与 `list-content`(内容) 是兄弟 div → turndown 输出孤立 "1."。`transformFeishuLists` 重建成 `<ol>/<ul><li>`
- **chrome 噪音**: `cleanWebpageMarkdown` feishuNoise 增加 Comments/Go to the first comment/无法加载评论/请重试 + Feishu TOC `- [title](#blockId)` + 空 heading `#`；标题净化去 ` - Feishu Docs` 后缀
- **候选评分**: 修完后 jina-md 常比 turndown-jina-html 分数高但代码块丢围栏 → 对 Feishu 给 HTML 源加分 `200 + 代码围栏数*200`（fetcher.ts fetchWebPage）
- **存量修复**: `scripts/repair-feishu-articles.ts <url> | --all`（容器内 `node -r ts-node/register/transpile-only`，不能 `npx ts-node`——会 MODULE_NOT_FOUND/类型错误）。重抓→重存，幂等
- **已知残留**: Feishu 页面真实图片不在 SSR HTML 里（JS 渲染+签名 URL），从 Feishu 抓不到图；文章图片靠正文里的原文链接(嵌入式推文)补

### 摘要层与递进式 RAG（借鉴 ai-research-os 索引→摘要→原文）

- **摘要层**: 每篇 100-200 字中文摘要存 `meta.json` 的 `summary` 字段。生成时机: 中文文章保存即生成;外文文章等 `translateArticleContent` 完成后 force 重生成(基于中文正文);30 分钟补偿扫描 `scanMissingSummaries(4)` 兜底;存量 `npm run backfill:summaries`(`ONLY=<file>` 单篇 force 重跑调 prompt)。Prompt 在 `prompts/summary.md`,输出经 `cleanSummaryOutput` 清洗(去围栏/「摘要:」前缀/引号)+ `looksLikeRefusal` 校验,失败留空等下轮扫描。**退避/停试/去重**（主题 `assignArticleTopics`/`scanUnassignedTopics` 同规则）: 按文件 in-flight Promise 去重（并发共享同一 Promise）；调 LLM 前同步预写 `summaryAttemptedAt`/`summaryFailureCount`/`summaryLastStatus`（主题 `topic*` 三字段），失败退避 5m→30m→2h→24h、连续失败 5 次永久停试（共用 `shouldRetryFailedAttempt`），`force: true` 绕过门控并在成功后清零计数；前置条件不满足（LLM 关闭/hidden/正文<100字/无摘要等）直接返回 null 不写失败 meta 不占扫描额度，扫描 `scanned` 只计真实 attempt；`saveTweet` 重存保留这 6 个退避字段（`translation-stop.test.ts` / `summary-topics-retry.test.ts`）
- **递进式 RAG**(synthesize.ts): 候选 `QA_CANDIDATES`(12) 篇各带摘要(无摘要回退 `contentKey` 前 200 字),仅前 `QA_FULLTEXT`(3) 篇展开原文摘录 `QA_ARTICLE_CHARS`(1200);摘要级观点 3 条、原文级 5 条。旧 `QA_TOP_K` 仍作别名
- **问答回流**: `/api/qa` 与 `/api/qa/stream` 结束后 `traceQA()`(question + answerGist 500 字 + sources)写 L1 `data/memory/trace/qa/`;流式要求回答 ≥20 字才记(半截错误流不记)。Surface/eventType 均加 `'qa'`,L2 consolidation prompt 通用无需改
- **已知既有问题**(2026-08-23 确认存在于 HEAD,与本次无关): `knowledge-api.test.ts` 挂起(express server 不关，本地跑全量需加 `--test-force-exit`), `synthesis.test.ts` topic-cluster 用例 1 失败

### 主题聚合目录（/topics，两层主题树）

- **定位**: 摘要层之上的归类层——每篇文章由 LLM 归入「大类 → 子类」形成可浏览目录，替代 `knowledge.html` 的「知识聚类」tab（`/api/knowledge/clusters` 接口保留，前端渲染已删）
- **双写结构**: `data/topics.json` 是唯一真相（注册表 cat → sub → fileName[]）；`meta.json` 的 `topics` 字段冗余存 `{catId,catName,subId,subName,primary}`，文章页/列表直接读 meta 不查注册表
- **命名漂移防线**: `normalizeTopicName()`（去全部空白 + 小写）在**全注册表**范围 find-or-create——prompt 里目录只列文章数 Top 50 子类，"没列到"不等于"该新建"，否则 LLM 换个写法就造重复类；`sanitizeAssignments` 限名长 20 字、最多 2 主题、按归一化名去重
- **move 语义**: `applyAssignments` 每次把文章从非目标子类摘除，force 重派不留残渣
- **文章页 chips 是补丁不是模板**: 文章 HTML 保存时已预渲染，主题却在摘要生成后才指派 → `patchArticleChips()` 用 `<!--topic-chips-->` 注释对**幂等替换**，注入 `<div class="article-content">` 之前，**全内联样式**（文章页 CSS 内嵌在 HTML、索引页没有）。chip 链接 `/topics?sub=<subId>`，topics.html 读到 query 就强制展开 + 滚动定位（`.flash`）
- **三层触发**: `saveTweetInternal` 摘要成功后 fire-and-forget 指派 → 外文文章在 `translateArticleContent` 完成后 force 重派（按中文重摘要后） → 30min 补偿扫描 `scanUnassignedTopics(4)`；存量 `npm run backfill:topics`（`ONLY=<file>` 单篇 force 重派、`LIMIT=<n>` 限量，并发 3 + 连续失败 10 熔断）
- **前置条件是"有摘要"**: `assignArticleTopics` 无摘要返回 null 交给摘要链路，所以顺序天然锁死为 翻译 → 摘要 → 主题。改动摘要生成时机时必须同步确认主题指派仍能触发
- **API**: `GET /api/topics`（浏览树，剔除 hidden/已删文章，顺带 `pruneRegistry` 回写脏引用）、`POST /api/topics/assign {fileName,force}`、`POST /api/topics/merge {fromSubId,toSubId}`（名称漂移的人工兜底：迁移文章 + 删源子类 + 同步改写 meta 冗余引用 + 重打 chips）
- **测试**: `src/services/topics.test.ts` 只测纯函数（`sanitizeAssignments`/`applyAssignments`/`pruneRegistry`/`buildAssignPayload`），LLM 与 IO 不在单测内

### 语义搜索（bge-small-zh-v1.5，512 维中文向量）

- **模型**: 旧 `all-MiniLM-L6-v2`(384 维英文)对中文查询基本无效。换 `Xenova/bge-small-zh-v1.5`(512 维)。bge 检索约定:**查询侧加指令前缀**「为这个句子生成表示以用于检索相关文章:」,文档侧(生成时)不加
- **模型切换清库**: `articles_vec` 存的是模型维数相关向量,换模型必须整表清空重生成。`search_meta` 表记 `embedding_model`;`openDb()` 检测记录 ≠ 当前模型且 `articles_vec` 有行时 `DELETE FROM articles_vec` 并 log。**老库升级路径**(search_meta 是新增表,老库无记录):`storedModel` 为 undefined 但可能有旧向量——按 `vecCount>0` 清,不能只看 `storedModel!==undefined`
- **维度防混库**: `semanticSearch` 对 `byteLength !== EMBEDDING_DIM*4` 的向量直接跳过(防 NaN 相似度)
- **低命中必须换通道，不能短路**: `searchArticles` 旧逻辑 CJK 分支「关键词 ≥1 命中就返回、不跑语义」（非 CJK 是 `>=3`）——**1 命中最毒**：0 命中会触发简化重试，1 命中是"自信地错"。现统一 `ftsResults.length >= 3` 才跳语义，1-2 命中时语义补召（关键词结果仍排前）。案例: 追问「还有吗」只召回 1 篇 → 答案咬死「知识库里只有这一篇」
- **追问改写禁专名**: `rewriteQueryForRetrieval` 若锚定上一条**助手回答**改写，会把文章标题/作者名/品牌名带进 query（ASCII 品牌词在 `scoreContentDoc` 里是硬 AND 条件），检索被锁死到单篇。prompt 已加「不要照搬历史回答中的专有名词，用通用主题词概括指代对象」；用户原文反而干净
- **QA 漏召回排查入口**: 先看 `data/memory/trace/qa/*.jsonl` 的 `sources` 字段——候选层丢的还是生成层丢的一眼可辨（该案例候选就 1 篇，属检索层）
- **模型权重下载**: huggingface.co 国内不通。`getEmbedder()` 设 `env.allowLocalModels=false` + `env.remoteHost = HF_REMOTE_HOST || 'https://hf-mirror.com'`;权重落 `data/.cache/transformers`(host 卷,首跑 ~95MB)。本地缓存已存在时 `allowLocalModels=false` 不影响读取(仍先查 cacheDir)
- **存量回填**: `npm run backfill:embeddings`(`scripts/backfill-embeddings.js`,容器内 `node scripts/backfill-embeddings.js`,需要 dist/)。幂等(`INSERT OR REPLACE`),逐篇 title+author+正文前 4000 字
- **Docker 镜像 sharp 坑**(踩过): `@xenova/transformers` 的 RawImage 模块 **import 时强校验 sharp**(`if(!s) throw "Unable to load image processing library"`),sharp 是硬依赖(非 optional)。**不能 stub sharp 为 null**(之前 `--ignore-scripts` + null stub 让整库 semantic 静默失效)。必须装真实 sharp: 其 0.32 install 脚本从 github 下载 libvips + sharp.node(国内超时),用 npmmirror 重定向两个下载点——`ENV npm_config_sharp_libvips_binary_host=https://npmmirror.com/mirrors/sharp-libvips`(sharp 当 distHost,URL 自动拼 `/v8.14.5/{filename}`;别用 `SHARP_DIST_BASE_URL`,它被直接当 baseUrl 不带版本路径会 404)+ `ENV npm_config_sharp_binary_host=https://npmmirror.com/mirrors/sharp`(覆盖 prebuild-install 的 sharp.node)。装不上时 node-gyp 回退源码编译(镜像有 g++/make/python3)。`npm rebuild better-sqlite3 --build-from-source` 保证原生绑定确定。**deploy.sh 的 base 哈希必须含 Dockerfile.base**(只 hash package*.json 会在仅改 Dockerfile 时沿用坏镜像)
- **`@xenova/transformers` 无 install 脚本**;onnxruntime-node 二进制内置 npm 包,不受 `--ignore-scripts`/镜像源影响

### 更新流程

```bash
npm run build
# 用 scp 不用 rsync（rsync 有过多次漏同步的案例）
# 改依赖/Dockerfile/deploy 时也要带上: Dockerfile.base package*.json deploy.sh(服务器 base 哈希含它们)
scp -i ~/Documents/hermes.pem -r \
  src/ scripts/ public/ nginx.conf upstream.conf \
  Dockerfile.base package.json package-lock.json deploy.sh \
  ubuntu@124.220.236.129:/home/ubuntu/tweet-disgest/
# 验证
ssh -i ~/Documents/hermes.pem ubuntu@124.220.236.129 \
  "grep '<关键改动>' /home/ubuntu/tweet-disgest/src/services/renderer.ts"
# 零停机部署
ssh -i ~/Documents/hermes.pem ubuntu@124.220.236.129 \
  "sudo sh /home/ubuntu/tweet-disgest/deploy.sh"
```

### 验收

部署后逐条验证：

```bash
# 1. 源文件已同步到服务器
ssh -i ~/Documents/hermes.pem ubuntu@124.220.236.129 \
  "grep '<关键改动>' /home/ubuntu/tweet-disgest/src/services/renderer.ts"

# 2. 容器正常运行（tweet-nginx + 一个 app）
ssh -i ~/Documents/hermes.pem ubuntu@124.220.236.129 \
  "sudo docker ps --format '{{.Names}} {{.Status}}'"

# 3. HTTP 返回 200
ssh -i ~/Documents/hermes.pem ubuntu@124.220.236.129 \
  "curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/"

# 4. 如果改了 renderTweetHtml 的样式，旧文章需运行迁移脚本
#    写一个 sed/正则批量替换 data/articles/*.html
```

**反复出现的新模式：**
- 修改后必须逐条验证，不可跳过
- "部署成功" ≠ 改动生效——必须在服务器上 grep 确认源文件已同步
- 浏览器强刷新（Cmd+Shift+R）确认前端生效

---

## Spec

### 1. 推文抓取

- **FxTwitter 优先**：主路径，`tweet.text.trim().length > 10` 视为有效
- **Twitter Article**：`tweet.article` 存在时总是解析 Draft.js blocks + entityMap，**文章正文比 `tweet.text` 长则采用正文**。X Article 发布推文的 `tweet.text` 常是 100+ 字符预览（`raw_text` 末尾带指向 `x.com/i/article/...` 的 t.co），不可用 `text.trim().length <= 30` 当判断门槛——会丢掉完整正文（历史 bug：OtherSideBJ_2085175270185848897 只存了预览）
- **引用推文带 X Article**：FxTwitter 会把「引用了一篇文章的引用推文」返回成外层 text 短（自身无 article）+ 被引用推文 text 是短预览（通常 >30 字，躲过 ≤30 重抓分支）+ `quote.article` 含完整正文。`expandQuoteOrRetweet` 必须直接 `parseArticleContent(q.article)`（正文长于预览即采用），否则只存预览丢全文（历史 bug：noahduck283_2091751867944735107 只存了 336 字预览）
- **Jina 泛化标题**：Jina 降级路径的 `Title:` 可能是 X 页面级标题「用户名 (@handle) on X」，不是文章标题。`parseJinaAiContent` 命中该模式（`/\(@\w+\)\s*on\s*X$/`）时改用正文首个 markdown 标题，否则列表会显示成页面标题（历史 bug：leo_xiaolei 标题变「刘多肉 (@leo_xiaolei) on X」；存量修复跑 `scripts/fix-generic-x-titles.ts`）
- **Jina AI 降级**：FxTwitter 失败后使用（国内不通，仅作后备）
- **oEmbed 兜底**：最后手段
- **全部失败**：返回明确错误信息

### 2. Twitter Article 解析（Draft.js → Markdown）

| Block Type | Markdown |
|-----------|----------|
| `unstyled` | 纯文本 + 内联样式（Bold→`**` Italic→`*` Code→`` ` `` Underline→`<u>` Strikethrough→`~~`） |
| `header-one/two/three` | `#` `##` `###` |
| `code-block` | ` ``` ` 围栏 |
| `blockquote` | `> ` |
| `ordered-list-item` | `1. 2. 3.`（连续块计数，断开重置） |
| `unordered-list-item` | `- ` |
| `atomic` | 查 entityMap：MARKDOWN→插入内容、DIVIDER→`---`、其他→`[IMG]` |

**entityMap** 是 `[{key, value}]` list，不是 dict。`value.type` 决定处理方式。

| Entity Type | 处理 |
|------------|------|
| MARKDOWN | 直接插入 markdown 内容 |
| DIVIDER | `---` |
| IMAGE | `[IMG]` → 映射到 media_entities 图片 |
| VIDEO | `[VIDEO]` → 映射到 media_entities 视频 |

**media_entities** 处理：
- `ApiImage` → `TweetPhoto`，生成 `[IMG:N]` 标记
- `ApiVideo` → `TweetVideo`（取最高码率 MP4），生成 `[VIDEO:N]` → 渲染 `<video>` 标签

**封面图**：`article.cover_media.media_info.original_img_url` → `[IMG:0]` 置顶。

**表格**：GFM markdown table（`| --- |`）由 marked 自动渲染为 `<table>`。

### 3. 图像处理

- **头像**：强制 `https://unavatar.io/x/{screen_name}`，禁止 pbs.twimg.com/profile_images
- **头图防误判**：`isAvatarUrl` 检测 unavatar.io、profile_images、尺寸后缀（`_normal`/`_400x400` 等）、本地文件 < 10KB
- **头图提取逻辑**：从正文开头遍历 `<!--IMG:N-->`，跳过所有头像，取第一个真实图片作为头图。不是只检查第一张
- **图片下载**：通过 `HTTPS_PROXY` 代理下载到 `data/images/`
- **头图位置**：标题之前，class="header-img"，CSS 破边全宽

### 4. HTML 渲染

- Markdown→HTML：marked + highlight.js
- @mention / #hashtag：自动转链接
- 头像：36px 圆形，article-meta 中
- 响应式：480px 断点
- 索引页：启动时自动生成，无文章时显示空状态
- **图标**：评论/转发/喜欢使用 X 风格 SVG（`ICONS` 常量），不用 emoji
- **列表页布局**：
  - `.item-row` 左右 padding 各 16px
  - 每条左侧显示博主头像（`meta-avatar`，18px 圆形，unavatar.io）
  - 元数据分行：作者名（`meta-author`）+ 时间（`meta-time`）
  - 数据指标：`article-stats` 内等间距 `stat`
- **菜单**：未读显示"标为已读"（调 `markRead`），已读显示"标为未读"（调 `markUnread`）
- **正文图片按原始尺寸渲染**：`.tweet-inline-img` 是 `max-width: 100%` + `margin: 20px auto`（原始尺寸、上限容器宽、居中），**不是 `width: 100%`**——否则微信栏目装饰图(324×124)、小程序码(430×430)等小图被拉满全宽显示成"图标过大"。大图(≥容器宽)视觉不变。视频封面盒 `.wechat-video-box .tweet-inline-img` 保持 `width: 100%` 铺满。存量修复 `scripts/migrate-inline-img-natural-size.ts`（3 个历史 CSS 变体精确替换，`.bak-inlineimg` 备份，幂等）
- **原文显式显示宽度必须保留**（2026-09-11 补）：上一条只解决"小图不被拉伸"，但**大原图被作者按 px 缩小显示**的情况照样错——公众号编辑器把图标/二维码设成固定 px（实测 430×430 的小程序码 `style="width:140px;height:140px"`、628×248 横幅 `width:235px`、372×1214 长条 `width:142px`、1080 横幅 `width:661px !important`）。旧收割只取 url（`photos.push({url,width:0,height:0})`）→ 宽度丢失 → 渲染成自然尺寸塞满整栏。修法：`parseWechatImgDisplayWidth()`（fetcher.ts，从 `<img>` style 抓 px 宽度存 `TweetPhoto.displayWidth`）+ renderer 输出内联 `style="width:Npx"`。**只设 width 不设 max-width**——内联 `max-width` 会盖掉 class 的 `max-width:100%`，661px 横幅在窄屏溢出；只设 width 时 class 的 max-width 仍在，效果 = `min(原文宽度, 容器宽)`。正则坑：前缀要含引号（`[;\s"']`），否则 `style="width: 142px"` 这种首个声明匹配不上；不能误匹配 `max-width`（靠连字符前缀卡住）；`data-w` ≤ 该宽度时丢弃（防上采样）。存量修复 `scripts/repair-wechat-img-width.ts`（`<url>` | `--all` | `--dry-run`，容器内 `node -r ts-node/register/transpile-only`，幂等）——**宽度只存在于原文 HTML，存量文章的 img 已换成 `[IMG:N]` 标记，本地恢复不了，只能重抓**

### 5. API

| 端点 | 方法 | 说明 |
|------|------|------|
| `/api/health` | GET | `{"status":"ok"}` |
| `/api/archive` | POST | 保存推文 `{url}` |
| `/api/pin` | POST | 置顶 `{id, pin}` |
| `/api/read` | POST | 标已读 |
| `/api/unread` | POST | 标未读 |
| `/api/delete` | POST | 删除 |
| `/` | GET | 索引页 |

### 6. Dockerfile 关键点

- `mkdir -p public` 必须在 `npm run build` 之前（postbuild 需要 public/）
- 环境变量：`USE_PROXY=1`, `HTTPS_PROXY=http://host.docker.internal:7890`
- `extra_hosts: host.docker.internal:host-gateway`

### 7. 已知陷阱

**部署相关：**
- **手动 `docker restart` app 容器后必须 `docker kill -s HUP tweet-nginx`**：nginx 只在启动/HUP 时解析 upstream 主机名并缓存 IP，app 容器重建/重启换 IP 后全站 502（deploy.sh 已内置 HUP，手动 restart 没有）
- **磁盘告警先清 docker**：`docker image prune -f` + `docker rmi tweet-disgest_app:<非活跃色>`。蓝绿双镜像 + base 重建会累积（32 个镜像曾占 11G）。**删非活跃色镜像是安全的**——`deploy.sh` 每次都 `docker build --no-cache -t $IMAGE:$NEXT` 重建，不依赖旧镜像
  - 2026-12-03 磁盘 100% 满（40G 用 38G），一轮清出 6.1G：`docker container prune -f`(191M) + `docker image prune -f`(1.3G) + `docker rmi` 非活跃色(2.1G) + `journalctl --vacuum-size=150M`(447M) + 清 `/var/log/*.1`/`*.gz` + `apt-get clean`(115M) + `npm cache clean`/删 `~/.npm/_npx`、`~/.cache/{node,typescript}`、`/tmp/lv`
  - **别清**：`~/.hermes`(7.2G 另一套 agent 的 state.db+skills)、`~/.cache/ms-playwright`(646M，ai-stock-hunter 的 PanWatch/雪球爬虫在用 chromium)、`~/.local/share/pnpm`(623M，store prune 后 0 可回收=全被引用)、`/swapfile`(4.1G，3.7G 内存的机器离不开 swap)、`/tmp/mf-*-stage.tar.gz`（里面是唯一的成品音频，不是缓存）、`data/videos` 里仍被 `../videos/` 引用的文件（350 个，删了文章视频就真没了）
- **rsync 不可靠，必须用 scp**：rsync 多次报告成功但文件未同步到服务器。现在统一 `scp -i ~/Documents/hermes.pem -r`
- **部署后必须验证服务器源文件**：scp 后 `grep <关键改动> /home/ubuntu/tweet-disgest/src/...` 确认，再执行 deploy.sh
- **docker-compose 1.29.2 有 ContainerConfig bug**：不能用来启停容器。构建用 `docker build`，容器管理用 `docker run/rm`，nginx 用 `kill -s HUP` 热重载
- **端口 3000 被占用时需手动清理**：`sudo docker rm -f $(sudo docker ps -aq)` 清场再启动
- **外部脚本绝不直接写 `data/meta.json`**（2026-11-30 踩过：一个批量重抓脚本用 `json.dump(open(META,'w'))` 回写 hidden 标志，与 app 的 `saveMeta()` 并发写同一文件 → 文件被截断+交错损坏，app `loadMeta()` 解析失败静默返回 `[]`，列表页 total=0，随时会被下一次 `saveMeta()` 覆盖成空库）。正确做法：**改 meta 必须「`docker stop` app → 写临时文件 + 校验 JSON + `os.replace()` 原子替换 → `docker start` + `docker kill -s HUP tweet-nginx`」**；只调 `/api/*` 接口不需要碰文件。恢复手段（本次靠这套救回 3482 条）：① `renderer.saveMeta/loadMeta` 无原子写，损坏后先 `cp` 留底；② 从损坏文件按大括号配对扫描逐条 `json.loads(strict=False)`  salvage（本次 2611 条）；③ 缺口由 `data/articles/*.html` 反解（`<title>`/`.author-name`/`.author-handle`/`.source-link href`/`.date`/`.stat`）+ `topics.json` 的 `categories[].subs[].articles[]` 补 `topics`；`savedTimestamp` 用文件 mtime，`tweetTimestamp` 按 `formatDate` 反解（容器本地时区，实测偏移 0）；④ `hidden` 用「被别的文章正文引用（本地 `/articles/x.html` 链接或 x.com status URL）且存档时间差 ≤600s」推断（实测 tp324/fp24/miss55）；⑤ `unread` 用 `data/memory/trace/articles/*.jsonl` 的 read 事件反推 false。永久丢失：`summary`/`contentKey` 原文（可靠补偿扫描重生成）
- **Jina 降级抓 x.com 会抓到「登录壳」页面**：FxTwitter 失败回退 Jina 时，未登录的 x.com 返回登录墙，`Title:` 是「登录或注册 X」被当文章标题存库（存量 5 篇）。修法：`fetcher.isGenericXTweetPageTitle()` 统一识别「(@handle) on X」/「登录或注册 X」/「Sign in|Log in|Welcome to X」/裸「X」，命中后回退正文首个 markdown 标题 → `deriveTitle`

**代码修改：**
- **改 CSS/样式必须改两处**：`renderTweetHtml()` 和 `renderIndexHtml()` 各有一个 `<style>` 块，变量/主题色/公共样式改一处另一处不生效。用 `replace_all: true`
- **linter 会实时改文件**：每次 Edit 前必须先 Read 获取最新内容，否则报「File has been modified since read」
- **mihomo 默认 `allow-lan: false`**：Docker 容器连不上代理（`/home/ubuntu/.config/mihomo/config.yaml`）
- **Docker 构建必须 `--no-cache`**：否则 COPY src 用缓存
- **`escapeHtml` 不接受 undefined**：模板中取字段时必须 `field || ''` 兜底
- **JS 模板拼接**：server-side（template literal）和 client-side（string concat）各一份，改功能时两边同步
- **文章页是静态 HTML**：`data/articles/*.html` 是保存时预渲染的。改了 `renderTweetHtml()` 后旧文需运行迁移脚本批量替换
- entityMap 是 list 不是 dict
- atomic 块内容在 entityMap 里，不在 block.text 里
- pbs.twimg.com 国内不通，图片必须走代理下载

**设计约定：**
- **蓝色表示可点击**：帖主昵称（`.meta-author`）用 `var(--text)` 而不是 `var(--accent)`，避免误导用户
- **暗色模式 accent 色要柔和**：用灰蓝色调如 `#7d93ad`，不能是亮蓝
- **样式强调要适度**：既不要太明显/太显眼，也不要太不明显——视觉改动幅度拿捏在中间，真机验证后再定稿（2026-07-26 用户纠正）

---

## 工作规范（防止反复修改）

### 自动部署守则

改完 Bug 或完成一个功能后：
1. **自动验证** — `npm run build` 通过 → 服务器 `grep` 确认改动 → `curl` 确认 HTTP 200
2. **验证通过后自动部署** — 不询问，直接走 scp + deploy.sh 流程
3. **旧文章迁移** — 如果改了 `renderTweetHtml()` 或其他影响存量 HTML 的代码，验证时检查旧文章，同步更新后 scp 到服务器
4. **验证失败** — 停下来修复，不部署
5. **验证通过后自动提交并 push** — 不询问，用 `/gcp` 按功能分组 commit + push 到 origin/main。部署闭环 = 验证 → 部署 → 提交推送，三段都自动，仅验证失败才停下问人。
   - push 走 SSH 代理：`git@github.com` **不吃 `https_proxy`**，必须显式带 `GIT_SSH_COMMAND='ssh -o ProxyCommand="/usr/bin/nc -X connect -x 127.0.0.1:7897 %h %p"'`，否则裸连挂死留僵尸 git 进程。
   - macOS 无 `timeout` 命令，git push 别套 `timeout`（直接 `command not found` 会让 push 根本没跑）。超时用 ssh 自带 `-o ConnectTimeout` / `-o ServerAliveInterval`。

即闭环：验证 → 通过 → 部署 → 提交推送。不需要逐条确认，除非验证失败。

### 存量文章默认不批量处理（省 token）

**默认只对明确指定的文章做处理，不对存量全量跑翻译/摘要/重抓等批量任务**——全量跑 token 浪费太大（2026-09-30 用户要求）。修复类改动验证 1-2 篇样本即可；确需全量时先报预估规模等用户确认。例外：`renderTweetHtml()` 模板类改动影响所有文章展示的，存量 HTML 同步仍属部署闭环一部分（上一条第 3 点），不算"批量处理"。

### 改前读代码

任何修改前，必须先完整阅读相关文件：
- `grep` 搜索所有引用位置，确认没有遗漏的副本
- 标注关键约束条件（如 `escapeHtml` 不接受 `undefined`、entityMap 是 list 不是 dict）
- 不做基于猜测的修改——不确定的数据结构先打印确认

### 改后跑验证

每次修改后执行验证清单：
- [ ] `npm run build` 成功
- [ ] 如果是样式改动：检查文章页 + 索引页 + 暗色模式 + 移动端
- [ ] 如果改了 `renderTweetHtml()`：考虑旧文章是否需要迁移脚本
- [ ] 本地验证通过后再部署
- [ ] 部署后逐条验证（见上方"验收"流程）
- [ ] 浏览器 Cmd+Shift+R 强刷新确认

<!-- OPENWIKI:START -->

## OpenWiki

This repository uses OpenWiki for recurring code documentation. Start with `openwiki/quickstart.md`, then follow its links to architecture, workflows, domain concepts, operations, integrations, testing guidance, and source maps.

The scheduled OpenWiki GitHub Actions workflow refreshes the repository wiki. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
