# 腾讯云日志服务 (CLS) MCP Server

[![npm version](https://img.shields.io/npm/v/cls-mcp-server)](https://www.npmjs.com/package/cls-mcp-server)
[![license](https://img.shields.io/npm/l/cls-mcp-server)](LICENSE)

[English](README.md) | **中文**

腾讯云日志服务（CLS）MCP Server，基于 [Model Context Protocol](https://modelcontextprotocol.io/) 实现，让大语言模型能够直接访问腾讯云 CLS 的日志检索、指标查询、告警管理等能力，无需编写代码即可完成日志分析。

> 📖 [腾讯云官方文档](https://cloud.tencent.com/document/product/614/118699#90415b66-8edb-43a9-ad5a-c2b0a97f5eaf)

## 核心能力

### 日志检索
| 工具名称 | 描述 |
| --- | --- |
| `SearchLog` | 根据查询条件搜索日志（CQL 语法） |
| `DescribeLogContext` | 获取指定日志的上下文（前后 N 条日志） |
| `TextToSearchLogQuery` | 将自然语言描述转换为 CLS 查询语句（CQL 专家） |
| `DescribeLogHistogram` | 获取指定时间范围内的日志分布直方图数据 |
| `DescribeIndex` | 获取日志主题的索引配置信息（字段索引、全文索引等） |

#### 继续查看原始日志

首次调用 `SearchLog` 时设置 `IncludePagination: true` 并省略 `Offset`，响应中包含 `Results` 和 `ListOver`。当 `ListOver` 为 false 且有新的游标时可继续查询。请保持时间范围和其他查询参数一致。

- 单主题查询时，将返回的 `Context` 和原来的 `TopicId` 一起传回。
- 多主题查询时，按 `TopicId` 匹配 `Topics.Infos`，把每个游标填入请求中 `Topics` 数组的对应条目，并检查 `Topics.Errors` 中的部分失败信息。

每次调用获取一页。传入游标后也会返回分页信息。普通检索和 SQL 分析仍返回数组。游标有效期与条数限制见 [CLS 检索分析日志接口](https://cloud.tencent.com/document/product/614/56447)。

### 指标查询
| 工具名称 | 描述 |
| --- | --- |
| `QueryMetric` | 查询指标主题的实时值（PromQL 语法） |
| `QueryRangeMetric` | 查询指标主题在时间范围内的数据趋势 |

### 告警管理
| 工具名称 | 描述 |
| --- | --- |
| `DescribeAlarms` | 获取告警策略列表，支持按条件过滤 |
| `DescribeAlertRecordHistory` | 查询告警触发/恢复历史记录 |
| `GetAlarmLog` | 查询告警执行详情日志 |
| `DescribeAlarmNotices` | 获取通知渠道组列表（邮件、短信、企业微信等） |
| `DescribeAlarmShields` | 获取指定通知渠道组的告警屏蔽规则列表 |
| `DescribeNoticeContents` | 获取通知内容模板列表 |
| `DescribeWebCallbacks` | 获取告警 Webhook 回调配置列表 |
| `GetAlarmDetail` | 通过告警通知 URL 获取告警详细信息（支持短链接/长链接） |

### 辅助工具
| 工具名称 | 描述 |
| --- | --- |
| `DescribeTopics` | 按名称、ID 或日志集搜索日志主题或指标主题 |
| `DescribeLogsets` | 获取日志集列表，支持按名称/ID 过滤 |
| `GetRegionCodeByName` | 按地区名称获取腾讯云区域代码 |
| `ConvertTimeStringToTimestamp` | 时间字符串转换为时间戳 |
| `ConvertTimestampToTimeString` | 时间戳转换为时间字符串 |

## 使用场景

- **自然语言日志查询** — 使用自然语言查询日志，无需掌握复杂的查询语法，大幅降低日志分析门槛。
- **智能运维排障** — 整合至运维排障流程中，智能分析系统异常，快速定位问题根因。
- **自动生成查询语句** — 通过 `TextToSearchLogQuery` 将自然语言自动转换为 CLS 查询语句，实现更精准高效的日志检索。
- **业务指标监控** — 查询并监控指标主题的实时值与历史趋势，及时掌握系统运行状态。
- **告警管理与分析** — 查看告警策略、查询告警触发/恢复历史记录、分析告警执行详情，快速了解告警状态。

## 配置参数说明

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `TRANSPORT` | 否 | `stdio` | MCP 传输方式，可选 `stdio`、`http`（Streamable HTTP）或 `sse` |
| `TENCENTCLOUD_SECRET_ID` | 是 | - | 腾讯云 API 密钥 SecretId |
| `TENCENTCLOUD_SECRET_KEY` | 是 | - | 腾讯云 API 密钥 SecretKey |
| `TENCENTCLOUD_API_BASE_HOST` | 否 | `tencentcloudapi.com` | 腾讯云 API 基础域名。在腾讯云 VPC 内网环境中应配置为 `internal.tencentcloudapi.com` |
| `MCP_AUTH_TOKEN` | 否 | - | `http` / `sse` 模式下的 Bearer Token。配置后，除 `/health` 外的所有请求都需携带 `Authorization: Bearer <token>`。**这只是最低限度的安全护栏，详见[安全说明](#安全说明)。** |
| `MCP_ALLOWED_ORIGINS` | 否 | - | `http` / `sse` 模式下允许的 `Origin` 列表，逗号分隔，如 `https://app.example.com`。配置后，携带不在列表中的 `Origin` 头的请求返回 `403`；不带 `Origin` 的请求不受影响。**仅为遵循 MCP 规范而提供，不是安全防护手段，详见[安全说明](#安全说明)。** |
| `MAX_LENGTH` | 否 | 不限制 | 返回内容最大长度，用于适配模型 Token 限制 |
| `PORT` | 否 | `3000` | `http` / `sse` 模式下的服务端口，服务监听全部网卡 |
| `TZ` | 否 | 系统时区 | 时区设置，如 `Asia/Shanghai`。在时间转换工具（`ConvertTimeStringToTimestamp`、`ConvertTimestampToTimeString`）中使用 |

## 安全说明

> ⚠️ **将本服务暴露到网络之前请务必阅读。**

**如何选择传输方式：** 在本机使用时，请使用 `stdio` 模式（见[方式一](#方式一npx-启动推荐的本机使用方式)），不会开放任何网络端口。`http` / `sse` 模式面向供其他机器访问的**远端 / 服务端部署**：服务监听全部网卡，且服务本身不做 `Host` 头校验或 DNS rebinding 防护。

本服务使用**同一套**腾讯云凭据（`TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY`）运行。任何能够访问 `http` / `sse` 端点的人，都可以调用全部工具，并读取**该凭据有权访问的所有日志**。因此，鉴权与网络隔离是部署方（也就是你）的责任。

**本项目的预期是：由部署方自行确保安全。** 你应当保证端点不会被不可信方访问，例如：

- 部署在 VPC / 私有网络内，绝不暴露到公网。
- 置于 API 网关、反向代理或 Ingress 之后，由网关层统一做鉴权（SSO / JWT / mTLS / IP 白名单）。
- 将凭据限制为**最小权限**的 CAM 子账号（仅授予实际需要的 CLS 操作与资源）。

### Bearer Token（最低安全护栏）

作为内置的基础防护，服务支持可选的静态 Bearer Token。配置 `MCP_AUTH_TOKEN` 后，除 `/health` 外的所有请求都必须携带：

```
Authorization: Bearer <MCP_AUTH_TOKEN>
```

未通过鉴权的请求将返回 `401 Unauthorized`。在 MCP 客户端配置中加入对应请求头即可使用：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "name": "cls-mcp-server",
      "type": "http",
      "isActive": true,
      "url": "http://<SERVER_HOST>:3000/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

> **该 Bearer Token 仅能满足最基本的安全需求。** 它是单一共享密钥，没有用户级隔离、没有轮换、也没有细粒度授权。它能降低随意/未授权访问的风险，但**并不能让本服务可以安全地公开暴露**。**请勿仅凭 Bearer Token 就把本服务作为公网公开访问的端点** —— 仍需按上文所述，通过网络与网关层控制访问。

### Origin 校验（仅为遵循规范）

MCP Streamable HTTP 规范要求服务端校验 `Origin` 头。为符合规范，可通过 `MCP_ALLOWED_ORIGINS` 配置逗号分隔的允许来源列表（协议 + 主机 + 端口，如 `https://app.example.com,http://localhost:5173`）。配置后，`Origin` 头不在列表中的请求将返回 `403`；不带 `Origin` 头的请求（非浏览器 MCP 客户端）以及 `/health` 不受影响。默认不启用。

> **该配置仅为遵循 MCP 规范而提供，不是安全防护手段**，也不改变上文的安全要求：`Origin` 只对浏览器发起的请求有意义，其他客户端可以任意设置。鉴权与网络隔离仍由部署方负责。

在 `stdio` 模式下不会暴露任何 HTTP 端点，也无需 token；凭据取自本机环境变量。

## 快速开始

### 方式一：NPX 启动（推荐的本机使用方式）

在 MCP 客户端的 `mcpServers` 配置中添加：

> **前置条件**：安装 [Node.js](https://nodejs.org/)（推荐 LTS 版本），准备腾讯云 [SecretId 和 SecretKey](https://console.cloud.tencent.com/cam/capi)。

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "isActive": true,
      "name": "cls-mcp-server",
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "cls-mcp-server@latest"
      ],
      "env": {
        "TRANSPORT": "stdio",
        "TENCENTCLOUD_SECRET_ID": "<YOUR_SECRET_ID>",
        "TENCENTCLOUD_SECRET_KEY": "<YOUR_SECRET_KEY>",
        "TZ": "Asia/Shanghai"
      }
    }
  }
}
```

> 如在腾讯云 VPC 内网环境中部署，可在 `env` 中添加 `"TENCENTCLOUD_API_BASE_HOST": "internal.tencentcloudapi.com"`。

### 方式二：自建 Streamable HTTP 模式

> **前置条件**：安装 [Node.js](https://nodejs.org/)（推荐 LTS 版本），准备腾讯云 [SecretId 和 SecretKey](https://console.cloud.tencent.com/cam/capi)。

> `http` / `sse` 模式面向远端部署：服务监听全部网卡。本机使用请优先选择 `stdio`（[方式一](#方式一npx-启动推荐的本机使用方式)），并确保部署方式符合[安全说明](#安全说明)。

本服务以**无状态模式**实现——每次请求独立创建会话、完成即释放，适合容器化与水平扩容。

1. 在当前目录创建 `.env` 文件：

```bash
TRANSPORT=http
TENCENTCLOUD_SECRET_ID=<YOUR_SECRET_ID>
TENCENTCLOUD_SECRET_KEY=<YOUR_SECRET_KEY>
# 如在腾讯云 VPC 内网环境中部署，取消下行注释
# TENCENTCLOUD_API_BASE_HOST=internal.tencentcloudapi.com
# 可选：启用内置 Bearer Token（仅为基础示例，详见「安全说明」）
# MCP_AUTH_TOKEN=<A_LONG_RANDOM_STRING>
PORT=3000
TZ=Asia/Shanghai
```

2. 启动服务：

```bash
npx -y cls-mcp-server@latest
```

3. 在 MCP 客户端中配置（将 `<SERVER_HOST>` 替换为客户端访问服务或其网关所用的地址）：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "name": "cls-mcp-server",
      "type": "http",
      "isActive": true,
      "url": "http://<SERVER_HOST>:3000/mcp"
    }
  }
}
```

> 如已启用 `MCP_AUTH_TOKEN`，请在上面的客户端配置中加入 `"headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }`。

### 方式三：自建 SSE 模式

> **前置条件**：安装 [Node.js](https://nodejs.org/)（推荐 LTS 版本），准备腾讯云 [SecretId 和 SecretKey](https://console.cloud.tencent.com/cam/capi)。

> `http` / `sse` 模式面向远端部署：服务监听全部网卡。本机使用请优先选择 `stdio`（[方式一](#方式一npx-启动推荐的本机使用方式)），并确保部署方式符合[安全说明](#安全说明)。

1. 在当前目录创建 `.env` 文件：

```bash
TRANSPORT=sse
TENCENTCLOUD_SECRET_ID=<YOUR_SECRET_ID>
TENCENTCLOUD_SECRET_KEY=<YOUR_SECRET_KEY>
# 如在腾讯云 VPC 内网环境中部署，取消下行注释
# TENCENTCLOUD_API_BASE_HOST=internal.tencentcloudapi.com
# 可选：启用内置 Bearer Token（仅为基础示例，详见「安全说明」）
# MCP_AUTH_TOKEN=<A_LONG_RANDOM_STRING>
PORT=3000
TZ=Asia/Shanghai
```

2. 启动服务：

```bash
npx -y cls-mcp-server@latest
```

3. 在 MCP 客户端中配置：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "name": "cls-mcp-server",
      "type": "sse",
      "isActive": true,
      "baseUrl": "http://<SERVER_HOST>:3000/sse"
    }
  }
}
```

> 如已启用 `MCP_AUTH_TOKEN`，请在上面的 SSE 客户端配置中加入 `"headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }` —— SDK 会在建立 `GET /sse` 连接及每次 `POST /messages` 时都携带该请求头。

### 方式四：源码安装

> **前置条件**：安装 [Node.js](https://nodejs.org/)（推荐 LTS 版本），准备腾讯云 [SecretId 和 SecretKey](https://console.cloud.tencent.com/cam/capi)。

1. 克隆仓库并构建：

```bash
git clone <repository-url>
cd cls-mcp-server
npm install
npm run build
```

2. **Stdio 模式** — 在 MCP 客户端的 `mcpServers` 配置中添加：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "isActive": true,
      "name": "cls-mcp-server",
      "type": "stdio",
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/cls-mcp-server/dist/index.js"
      ],
      "env": {
        "TRANSPORT": "stdio",
        "TENCENTCLOUD_SECRET_ID": "<YOUR_SECRET_ID>",
        "TENCENTCLOUD_SECRET_KEY": "<YOUR_SECRET_KEY>",
        "TZ": "Asia/Shanghai"
      }
    }
  }
}
```

> 如在腾讯云 VPC 内网环境中部署，可在 `env` 中添加 `"TENCENTCLOUD_API_BASE_HOST": "internal.tencentcloudapi.com"`。

3. **Streamable HTTP 模式**（远端部署，详见[安全说明](#安全说明)）— 在项目根目录创建 `.env` 文件：

```bash
TRANSPORT=http
TENCENTCLOUD_SECRET_ID=<YOUR_SECRET_ID>
TENCENTCLOUD_SECRET_KEY=<YOUR_SECRET_KEY>
# 如在腾讯云 VPC 内网环境中部署，取消下行注释
# TENCENTCLOUD_API_BASE_HOST=internal.tencentcloudapi.com
# 可选：启用内置 Bearer Token（仅为基础示例，详见「安全说明」）
# MCP_AUTH_TOKEN=<A_LONG_RANDOM_STRING>
PORT=3000
TZ=Asia/Shanghai
```

启动服务：

```bash
npm run start
```

然后在 MCP 客户端中配置：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "name": "cls-mcp-server",
      "type": "http",
      "isActive": true,
      "url": "http://<SERVER_HOST>:3000/mcp"
    }
  }
}
```

> 如已启用 `MCP_AUTH_TOKEN`，请在客户端配置中加入 `"headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }`。

4. **SSE 模式**（远端部署，详见[安全说明](#安全说明)）— 在项目根目录创建 `.env` 文件：

```bash
TRANSPORT=sse
TENCENTCLOUD_SECRET_ID=<YOUR_SECRET_ID>
TENCENTCLOUD_SECRET_KEY=<YOUR_SECRET_KEY>
# 如在腾讯云 VPC 内网环境中部署，取消下行注释
# TENCENTCLOUD_API_BASE_HOST=internal.tencentcloudapi.com
# 可选：启用内置 Bearer Token（仅为基础示例，详见「安全说明」）
# MCP_AUTH_TOKEN=<A_LONG_RANDOM_STRING>
PORT=3000
TZ=Asia/Shanghai
```

启动服务：

```bash
npm run start
```

然后在 MCP 客户端中配置：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "name": "cls-mcp-server",
      "type": "sse",
      "isActive": true,
      "baseUrl": "http://<SERVER_HOST>:3000/sse"
    }
  }
}
```

> 如已启用 `MCP_AUTH_TOKEN`，请在 SSE 客户端配置中加入 `"headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }` —— SDK 会在 `GET /sse` 与每次 `POST /messages` 时都携带该请求头。

### 方式五：Docker 部署

> **前置条件**：安装 [Docker](https://docs.docker.com/get-docker/)，准备腾讯云 [SecretId 和 SecretKey](https://console.cloud.tencent.com/cam/capi)。

1. 构建 Docker 镜像：

```bash
docker build -t cls-mcp-server .
```

2. 启动容器（默认 Streamable HTTP 模式）：

> 如在腾讯云 VPC 内网环境中部署，可添加 `-e TENCENTCLOUD_API_BASE_HOST=internal.tencentcloudapi.com`。

```bash
docker run -d -p 3000:3000 \
  -e TENCENTCLOUD_SECRET_ID=<YOUR_SECRET_ID> \
  -e TENCENTCLOUD_SECRET_KEY=<YOUR_SECRET_KEY> \
  -e TZ=Asia/Shanghai \
  --name cls-mcp-server \
  cls-mcp-server
```

> 如需使用 SSE 传输，可追加 `-e TRANSPORT=sse`，客户端以 `"type": "sse"` 指向 `/sse`。

> 如需启用内置 Bearer Token，可追加 `-e MCP_AUTH_TOKEN=<A_LONG_RANDOM_STRING>`；如需启用规范要求的 `Origin` 校验，可追加 `-e MCP_ALLOWED_ORIGINS=<ORIGINS>`。**这只是最低安全护栏，请勿将容器端口暴露到公网，详见[安全说明](#安全说明)。**

3. 在 MCP 客户端中配置：

```json
{
  "mcpServers": {
    "cls-mcp-server": {
      "name": "cls-mcp-server",
      "type": "http",
      "isActive": true,
      "url": "http://<SERVER_HOST>:3000/mcp"
    }
  }
}
```

> 将 `<SERVER_HOST>` 替换为客户端访问服务（或其前置网关）所用的地址。

## License

[Apache License 2.0](LICENSE)
