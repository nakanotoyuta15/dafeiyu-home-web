# 大肥鱼之家（Web 端）

<img width="1610" height="1280" alt="image" src="https://github.com/user-attachments/assets/e8ce3ea1-0b62-47d7-ba06-d1439e371049" />
<img width="1440" height="860" alt="aa2ffc7c4cfddc953443a2327b95c326" src="https://github.com/user-attachments/assets/701e2f49-15ae-4661-b7be-4c2f7648c407" />
<img width="1213" height="763" alt="image" src="https://github.com/user-attachments/assets/72c6d8de-c5fa-49fa-8ad8-d5bf9736d607" />


基于官方开源项目 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo)（MIT）扩展的轻量级 AI 聊天网页应用。无需自建业务后端，浏览器直接连接 DeepSeek API 与你自己的云存储服务，并可与配套安卓客户端 [`dafeiyu-home-android`](https://github.com/nakanotoyuta15/dafeiyu-home-android) 100% 协议互通。

## 核心功能

### 保留官方纯净体验
- 多会话管理、分支版本切换、流式回复、深度思考、联网搜索与引用来源展示。
- 支持附件上传、语音输入与朗读、Markdown / 代码高亮 / KaTeX 公式 / Mermaid 图表。
- 简中 / 英文界面、浅色 / 深色 / 跟随系统主题、移动端自适应布局与本地 ZIP 历史导入导出。

### 本项目新增特性
- **多后端云同步与端到端加密（E2EE）**
  - 支持 **WebDAV（含坚果云防 503 限流退避优化）**、**S3 兼容存储（R2 / OSS / MinIO 等）** 与 **GitHub 私有仓库**。
  - 可选开启 **ELW1 端到端加密**（Argon2id + HKDF-SHA512 + XChaCha20-Poly1305），开启后 API Key 仅以密文存储在 `secrets.enc` 中，明文模式绝不上传 API Key。
  - 支持跨设备无损分支合并（**全迭代算法，12,000+ 条超长对话链零栈溢出**）、90 天删除墓碑传播、附件懒加载、O(1) 增量跳过与分批自动同步。
- **会话置顶与参考图风格菜单**
  - 侧边栏独立 **「置顶」** 分组，支持桌面端点击 `...` / 右键、移动端长按弹出圆角分隔线菜单。
  - 置顶状态随云同步跨端合并（按最新 `pinnedAt` 判定，取消置顶不会复活）。
- **三步关键词对话检索**
  - 输入关键词 → 命中会话列表 → 一问一答预览（柔和琥珀色高亮关键词，适配深浅色主题）→ 精准跳转至原会话对应消息与分支（带脉冲高亮定位）。
- **多选对话分享与导出**
  - 会话顶栏一键进入多选模式，支持勾选单条与 **「连选到此」一键区间连选**（桌面端同时支持 `Shift + 点击`），进入/退出选择模式严格锁定阅读滚动位置。
  - 支持 **导出 Markdown 图文包（`.zip`，含 `.md` 与 `assets/` 图片目录）**、纯 **`.md`**、纯 **`.txt`**、高清离线对话长图 **`.png`** 以及可独立浏览的离线分享页 **`.html`**。
  - 导出文件名自动附带 `_Memory_YYYY_MM_DD_HH-MM` 时间戳，便于归档与检索。
- **细节与性能打磨**
  - AI 思考过程默认折叠，点击标题栏可随时展开。
  - 修复超长对话打开时停在顶部的问题，稳定贴底显示最新对话。
  - 移动端输入区单行紧凑布局、侧边栏 GPU 合成流畅过渡动画、锁定横向误滑。

## 快速开始

环境要求：Node.js 22.12+ 与 pnpm。

```sh
git clone https://github.com/nakanotoyuta15/dafeiyu-home-web.git
cd dafeiyu-home-web
pnpm install
pnpm dev
```

打开 `http://localhost:8090` 即可使用（首次使用请在「设置 → 数据管理」填入你的 API Key）。

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 启动本地开发服务器 |
| `pnpm build` | 生产构建输出至 `dist/` |
| `pnpm type` | TypeScript 类型检查 |
| `pnpm lint` | oxlint 代码检查 |
| `pnpm test` | 运行单元与集成测试（含加密、同步、搜索、导出与超长链合并压测） |

## 本地常驻服务（可选）

`scripts/` 目录提供了静态服务与同源反向代理脚本 `serve-dist.mjs`（内置 `/__sync_proxy__`，解决浏览器直连 WebDAV / S3 的 CORS 跨域问题，并带 SSRF 安全防护）。

## 隐私与安全声明

- 本项目**不包含**任何预设的 API Key、个人云盘账号或签名密钥。
- 所有聊天记录与附件默认存储在你本地浏览器 `IndexedDB` 中，仅在你主动启用云同步时加密或同步至你自行配置的存储后端。
- 如果你使用坚果云等 WebDAV 免费版遇到频率限制，建议切换至 GitHub 私有仓库或 Cloudflare R2。

<img width="1037" height="1516" alt="11524aef258f05896293febccd0f77ea" src="https://github.com/user-attachments/assets/36b405da-9311-46df-8aaf-8d371d6adc64" />


## 开源协议

基于 [MIT](LICENSE) 协议开源。原项目版权归 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo) 作者所有。
