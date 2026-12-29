# X 公开数据采集

用你自己的 X 账号，在本机 Chrome 里搜索公开帖子，把帖子和作者资料存到本地数据库。例如搜索“返佣”，找出相关账号的简介、粉丝数和帖子。

- **只读**：不会发帖、点赞、关注或私信，这类请求会被程序拦截。
- **密码不经过程序**：由你在 Chrome 里自己登录，程序只使用登录后的会话。
- **不绕过验证**：遇到验证码、限流或封禁时停止采集，验证需要你自己处理。

> [!WARNING]
> X 的服务条款限制自动化采集，使用本项目可能导致账号被限制或封禁。请只用你自己的、可以承受损失的账号，不要用主账号，并遵守当地法律和数据保护规定。

目前是可行性验证版本，只在 macOS 上实际运行过。

## 准备

- [Node.js](https://nodejs.org/) 24 或以上
- Google Chrome
- 一个能在网页上正常登录的 X 账号

不需要安装数据库，数据默认存在项目的 `data/` 文件夹。

## 快速开始

### 1. 安装

```bash
git clone https://github.com/ellisgeeker/ai-expand-customer.git
cd ai-expand-customer
npm install
```

如果 npm 提示 `install-scripts` 警告，可以忽略，不影响使用。

### 2. 填写账号配置

```bash
cp config/accounts.example.json config/accounts.json
```

只有一个账号、不用代理时，把 `config/accounts.json` 的内容换成：

```json
{
  "accounts": [
    {
      "handle": "my_account",
      "region": "HK",
      "timezone": "Asia/Hong_Kong",
      "locale": "zh-HK",
      "registeredAt": "2025-01-01",
      "activeHours": [9, 23],
      "dailyQuota": 300,
      "egressIp": "你的公网 IP",
      "direct": true
    }
  ],
  "keywords": ["返佣 lang:zh"]
}
```

| 字段 | 怎么填 |
|---|---|
| `handle` | 给账号起的本地名称，后面的命令要用，不需要和 X 用户名一致。只能用字母、数字、下划线，最多 20 个字符 |
| `region`、`timezone`、`locale` | 账号所在的地区、时区和语言 |
| `registeredAt` | X 账号的注册日期。请如实填写，新账号会自动降低采集量（见[采集限制](#采集限制)） |
| `activeHours` | 允许采集的时段，按 `timezone` 计算。`[9, 23]` 表示 9 点到 23 点 |
| `dailyQuota` | 每天最多读取多少条，上限 2000，建议从 300 开始 |
| `egressIp` | 用 Chrome 打开 <https://api.ipify.org>，填页面上显示的 IP。每次采集前都会核对 |
| `direct` | 填 `true` 表示使用本机网络，最多一个账号可以这样用 |
| `proxy` | 使用代理时填写，格式见示例文件。和 `direct` 只能二选一。代理有用户名和密码时，登录步骤里 Chrome 可能会弹窗要求再输入一次 |
| `keywords` | 自动采集（`run`）使用的搜索词 |

这个文件**不要填 X 密码**。它已被 Git 忽略，不会上传。

### 3. 登录 X

```bash
npm run scraper -- login my_account
```

1. 在打开的 Chrome 窗口里登录 X，验证码也由你自己完成。
2. 登录后先不要关窗口，等终端提示“会话已写入”，通常需要约 30 秒。
3. 按 Cmd+Q 完全退出这个 Chrome。终端显示“登录成功”就可以了。

登录状态会保存在 `data/profiles/`，失效前不用重复登录。**这个文件夹等同于你的登录凭证，不要发给别人。**

### 4. 试采一次

```bash
npm run scraper -- try my_account search "返佣 lang:zh" --limit 20 --headed
```

`--headed` 会显示浏览器窗口，方便观察。看到类似 `20 条，新 20，成功` 就说明跑通了。

### 5. 查看结果

在项目目录运行下面的命令，按粉丝数列出采到的账号：

```bash
node --input-type=module -e '
import { sql } from "drizzle-orm";
import { openDb } from "./src/db/client.ts";
const h = await openDb({ dir: "data/pg" });
const r = await h.db.execute(sql`
  select username, (public_metrics->>$$followers_count$$)::int as followers, left(description, 60) as bio
  from x_users order by 2 desc nulls last limit 50`);
console.table(r.rows);
await h.close();'
```

帖子在 `x_posts` 表，账号在 `x_users` 表，字段见 [src/db/schema.ts](src/db/schema.ts)。

也可以生成当天的采集报告，包含成功率和 20 条随机样本：

```bash
npm run scraper -- report
```

报告按 UTC 日期统计，同时保存在 `data/reports/`。

## 命令

| 命令 | 作用 |
|---|---|
| `login <账号>` | 打开 Chrome，人工登录 |
| `try <账号> search "<搜索词>"` | 搜索一次 |
| `try <账号> timeline <用户名>` | 读取某个用户的帖子 |
| `try <账号> replies <帖子ID>` | 读取某条帖子的评论（还没有在真实页面上验证过） |
| `run --once` | 按 `keywords` 采集一轮，每个账号最多约 40 分钟 |
| `run` | 按配额持续采集，按 Ctrl+C 停止 |
| `report [--day 2026-01-01]` | 生成某天的报告 |
| `resume <账号>` | 你处理完 X 的验证后，恢复该账号 |
| `resume-op <操作>` | 修好解析问题后，恢复被暂停的操作 |

都要加上前缀 `npm run scraper --`，例如 `npm run scraper -- run --once`。

`run` 除了搜索，还会读取相关作者的主页和热门帖子的评论。其中评论采集还没有在真实页面上验证过，失败较多时程序会自动暂停这一项，不影响搜索。建议先用 `try` 确认正常，再用 `run --once`，最后才用 `run`。

## 搜索词怎么写

| 写法 | 说明 |
|---|---|
| `返佣 lang:zh` | 只看中文帖子 |
| `"带单" (合约 OR 交易所 OR BTC)` | 中文词加英文双引号才是精确匹配，否则 X 可能把“带单”拆成“带”和“单” |
| `affiliate (crypto OR exchange) lang:en` | 用限定词排除无关行业 |

搜索词里有双引号时，在命令行外面用单引号包住：

```bash
npm run scraper -- try my_account search '"带单" (合约 OR 交易所 OR BTC)' --headed
```

写进 `accounts.json` 时，双引号要写成 `\"`。

## 采集限制

为了降低账号风险，程序会自动限速：

- 每小时最多读取每日配额的 1/6。配额 300 就是每小时 50 条。
- 注册不满 14 天的账号只用 10% 的配额，第 3 周用 50%，之后才用满。例如配额 300 的新账号，前两周每天只能读 30 条、每小时 5 条。
- 遇到限流或拒绝访问时，账号冷却 24 到 72 小时。
- 要求验证或重新登录时停止该账号，等你人工处理。
- 同一账号固定使用同一个出口 IP，IP 不符时不会访问 X。

## 常见提示

| 提示 | 怎么办 |
|---|---|
| `出口 IP 不符` | 网络或 VPN 节点变了。切回原来的网络；如果确实换了网络，把 `egressIp` 改成提示里“实际”后面的 IP |
| `小时或日配额已用完` | 等一小时左右再试；如果当天的配额用完了，要等到满 24 小时 |
| `不在活跃时段` | 等到 `activeHours` 的时段再运行 |
| `还没有登录` | 重新执行 `login` |
| `没有检测到登录会话` | 可能关窗口太早。重新执行 `login`，等到“会话已写入”再退出 |
| `需要人工处理` | 执行 `login` 打开 Chrome，处理完 X 的提示后，再执行 `resume <账号>` |
| `冷却到 …` | X 限制了访问，等到提示的时间，不要反复重试 |
| `内嵌数据库正被进程 … 使用` | 已有一个采集任务在运行，等它结束 |
| 找不到 Chrome | 用环境变量 `CHROME_PATH` 指定登录时使用的 Chrome 程序路径 |

如果电脑休眠，采集会中断。macOS 可以在命令前加 `caffeinate -i` 防止自动休眠，但合上盖子仍会休眠。

## 开发

```bash
npm run typecheck
```

测试代码没有包含在这个仓库里，所以 `npm test` 会提示找不到测试。

## 数据和隐私

- `data/` 和 `config/accounts.json` 都不会提交到 Git。
- 采集结果包含他人的公开资料，请妥善保管，不要转卖或公开传播。
- 原始响应保留 7 天，帖子和账号数据保留 30 天，过期后会在程序运行时自动清理。
