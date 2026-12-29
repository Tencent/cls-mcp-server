#!/usr/bin/env node

import { timingSafeEqual } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import 'dotenv/config';
import express from 'express';

import { TIMEZONE_SHANGHAI, SEARCH_TIME_TEXT_FORMAT, ISO_8601_TIME_FORMAT } from './constants';
import { registerAlarmTools } from './tools/alarm';
import { registerLogSearchTools } from './tools/log-search';
import { registerMetricTools } from './tools/metric';
import { registerUtilityTools } from './tools/utility';
import { createClsClient } from './utils';

export { TIMEZONE_SHANGHAI, SEARCH_TIME_TEXT_FORMAT, ISO_8601_TIME_FORMAT };

function createMcpServer() {
  const mcpServer = new McpServer({
    name: 'cls-mcp-server',
    // 构建时由 webpack DefinePlugin 注入 package.json 版本,回退 0.0.0 便于在未构建/测试环境识别
    version: process.env.CLS_MCP_SERVER_VERSION || '0.0.0',
  });

  registerLogSearchTools(mcpServer, createClsClient);
  registerMetricTools(mcpServer, createClsClient);
  registerAlarmTools(mcpServer, createClsClient);
  registerUtilityTools(mcpServer, createClsClient);

  return mcpServer;
}

export { createMcpServer };

/**
 * 解析端口号:非合法整数(NaN/<=0/>=65536)时回退到 fallback 并打印 warning。
 * 防止 `Number("abc") === NaN` 时 app.listen(NaN) 静默绑定到随机端口、排障困难。
 */
export function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
    return parsed;
  }
  console.warn(`[MCP] Invalid PORT value "${value}", falling back to ${fallback}.`);
  return fallback;
}

/**
 * 从 `Authorization: Bearer <token>` 中取出 token;不匹配则返回空字符串。
 */
function extractBearerToken(header: string | undefined): string {
  if (!header) return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? '';
}

/**
 * 常量时间字符串比较,避免按字符提前返回带来的时序侧信道。
 * 长度不同直接判否(长度本身不是秘密,泄露长度不构成有效攻击面)。
 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Bearer Token 鉴权中间件。
 *
 * 定位:这是**最基本**的一道护栏,用于阻止未授权调用方直接使用本服务内嵌的
 * 腾讯云凭据访问 CLS。它**不能**替代网络层防护——生产部署仍应通过内网、
 * 网关、mTLS、IP 白名单等手段收敛暴露面(见 README「安全说明」)。
 *
 * 行为:
 *  - `/health` 始终放行,供 k8s 探针/负载均衡健康检查使用。
 *  - 未配置 `MCP_AUTH_TOKEN` 时保持放行(向后兼容),但会打印一次性 warning,
 *    提醒部署方当前无鉴权。
 *  - 配置后,`Authorization: Bearer <MCP_AUTH_TOKEN>` 不匹配则返回 401,
 *    并附带 `WWW-Authenticate` 头。
 */
export function createAuthMiddleware(): express.RequestHandler {
  const token = (process.env.MCP_AUTH_TOKEN || '').trim();
  if (!token) {
    console.warn(
      '[MCP] MCP_AUTH_TOKEN is not set. The HTTP/SSE endpoint is NOT authenticated. ' +
        'Do not expose it to the public internet; restrict access via network/gateway controls.',
    );
  }

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // 健康检查与探针必须保持可达
    if (req.path === '/health') return next();
    // 未配置 token 视为不启用鉴权(向后兼容)
    if (!token) return next();

    const provided = extractBearerToken(req.header('authorization'));
    if (provided && safeEqual(provided, token)) return next();

    res.set('WWW-Authenticate', 'Bearer realm="cls-mcp-server"');
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Unauthorized: missing or invalid bearer token.' },
      id: null,
    });
  };
}

/**
 * 解析绑定地址。默认只监听 loopback,避免 http/sse 模式默认暴露到局域网。
 * HOST 未配置或为空白时回退 127.0.0.1;显式设置(如 0.0.0.0)时原样使用。
 */
export function resolveBindHost(value: string | undefined = process.env.HOST): string {
  const host = (value ?? '').trim();
  return host || '127.0.0.1';
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** 去掉 Host 头的端口部分,IPv6 保留方括号。 */
function stripPort(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(0, end + 1) : value;
  }
  return value.replace(/:\d+$/, '');
}

/**
 * 允许出现在 Host / Origin 里的主机名。
 * loopback 始终允许;绑定地址本身(非通配)与 MCP_ALLOWED_HOSTS 可补充显式信任的域名。
 */
function allowedRequestHosts(): Set<string> {
  const hosts = new Set(LOOPBACK_HOSTS);
  const bind = resolveBindHost().toLowerCase();
  if (bind && bind !== '0.0.0.0' && bind !== '::' && !LOOPBACK_HOSTS.has(bind)) {
    hosts.add(stripPort(bind));
  }
  for (const raw of (process.env.MCP_ALLOWED_HOSTS || '').split(',')) {
    const extra = raw.trim().toLowerCase();
    if (extra) hosts.add(extra);
  }
  return hosts;
}

function rejectUntrusted(res: express.Response, message: string): void {
  res.status(403).json({
    jsonrpc: '2.0',
    error: { code: -32000, message },
    id: null,
  });
}

/**
 * Host / Origin 校验中间件。
 *
 * MCP Streamable HTTP 规范要求校验 Origin 并对不合法来源返回 403,以防止
 * 浏览器页面借用本机服务;Host 校验同时阻断 DNS rebinding。/health 放行,
 * 供探针和负载均衡健康检查使用。
 *
 * 行为:
 *  - Host 只允许 loopback、HOST 指定的绑定地址以及 MCP_ALLOWED_HOSTS 白名单。
 *  - 无 Origin 头(非浏览器客户端)放行;存在 Origin 时要求 http(s) 且
 *    主机名在上述白名单内,否则返回 403 与 JSON-RPC envelope。
 */
export function createRequestValidationMiddleware(): express.RequestHandler {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path === '/health') return next();

    const allowed = allowedRequestHosts();
    const host = (req.header('host') || '').trim().toLowerCase();
    if (!host || (!allowed.has(stripPort(host)) && !allowed.has(host))) {
      rejectUntrusted(res, 'Forbidden: untrusted Host header.');
      return;
    }

    const origin = req.header('origin');
    if (origin) {
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        rejectUntrusted(res, 'Forbidden: invalid Origin header.');
        return;
      }
      const originHost = parsed.host.toLowerCase();
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        (!allowed.has(parsed.hostname.toLowerCase()) && !allowed.has(originHost))
      ) {
        rejectUntrusted(res, 'Forbidden: untrusted Origin header.');
        return;
      }
    }

    return next();
  };
}

/** 非 loopback 绑定必须配置 token,否则拒绝启动(fail closed)。 */
function assertBindAllowed(host: string): void {
  if (!LOOPBACK_HOSTS.has(host.toLowerCase()) && !(process.env.MCP_AUTH_TOKEN || '').trim()) {
    console.error(
      '[MCP] Refusing to start: HOST is not loopback and MCP_AUTH_TOKEN is not set. ' +
        'Set MCP_AUTH_TOKEN or bind to 127.0.0.1.',
    );
    process.exit(1);
  }
}

/**
 * 构建 Streamable HTTP 模式下的 Express 应用,以无状态模式运行:
 * 每个 POST /mcp 请求独立创建 McpServer + Transport,请求结束即释放,
 * 无需维护会话、心跳、空闲超时等状态,天然支持水平扩容。
 *
 * 不调用 listen,便于测试用 supertest 或 SDK Client 直接打。
 */
export function createHttpApp(): express.Application {
  const app = express();

  // Host / Origin 校验先于鉴权:拦截 DNS rebinding 与跨站请求
  app.use(createRequestValidationMiddleware());
  // 全局鉴权:覆盖 /mcp 及未来新增路由;/health 在中间件内部放行
  app.use(createAuthMiddleware());

  // body parser 仅挂在 /mcp 路由级,/health 不解析 body
  app.post('/mcp', express.json({ limit: '4mb' }), async (req, res) => {
    const server = createMcpServer();
    const streamTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // 无状态模式
    });

    // 请求结束或客户端断开时,释放本次请求对应的 transport/server 资源
    res.on('close', () => {
      streamTransport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(streamTransport);
      await streamTransport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[MCP] streamable-http request error:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  // 无状态模式下不支持 GET(服务端→客户端推送)与 DELETE(终止会话),按规范返回 405
  const methodNotAllowed = (_req: express.Request, res: express.Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode.' },
      id: null,
    });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  // 健康检查端点
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  return app;
}

/**
 * 启动 Streamable HTTP server,绑定优雅关闭。
 * @param port 监听端口,默认从 process.env.PORT 解析或回退 3000
 * @param registerSignals 是否注册 SIGTERM/SIGINT。测试场景应传 false 避免污染。
 * @returns http.Server 实例,测试中可直接 close()
 */
export function startHttpServer(port?: number, registerSignals = true, host: string = resolveBindHost()) {
  const app = createHttpApp();
  const resolvedPort = port ?? parsePort(process.env.PORT, 3000);
  const httpServer = app.listen(resolvedPort, host);

  httpServer.on('listening', () => {
    const addr = httpServer.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : resolvedPort;
    console.log(`Started cls-mcp-server in streamable-http transport on ${host}:${actualPort}.`);
  });
  httpServer.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`[MCP] Failed to listen on port ${resolvedPort}:`, error?.code || error);
    process.exit(1);
  });

  // 优雅关闭:
  //  1) close() 停止接受新连接,等待飞行中的请求结束
  //  2) closeIdleConnections() 立即关空闲 keep-alive 连接,避免它们撑满 grace period
  //  3) 15s 后 closeAllConnections() 强关仍存活的连接
  //  4) 25s 兜底 process.exit,略小于 K8s 默认 grace period (30s)
  const gracefulShutdown = () => {
    console.log('[MCP] Shutting down streamable-http server...');
    httpServer.close(() => process.exit(0));
    httpServer.closeIdleConnections();
    setTimeout(() => {
      console.warn('[MCP] Forcing close of all remaining connections.');
      httpServer.closeAllConnections();
    }, 15_000).unref();
    setTimeout(() => {
      console.warn('[MCP] Graceful shutdown timed out, forcing exit.');
      process.exit(0);
    }, 25_000).unref();
  };

  if (registerSignals) {
    process.on('SIGTERM', gracefulShutdown);
    process.on('SIGINT', gracefulShutdown);
  }

  return httpServer;
}

/**
 * 构建 SSE 模式下的 Express 应用。
 *
 * SSE 是有状态传输:每个 `GET /sse` 建立一个长连接并分配 session,后续
 * `POST /messages?sessionId=...` 复用该 session。为此内置心跳保活与空闲超时清理。
 *
 * 不调用 listen,便于测试直接挂到随机端口。返回 `closeAllSessions` 供测试/优雅关闭时清理。
 */
export function createSseApp(): { app: express.Application; closeAllSessions: () => void } {
  const app = express();

  // Host / Origin 校验先于鉴权:拦截 DNS rebinding 与跨站请求
  app.use(createRequestValidationMiddleware());
  // 全局鉴权:覆盖 /sse 与 /messages;/health 在中间件内部放行
  app.use(createAuthMiddleware());

  const SESSION_IDLE_TIMEOUT = 5 * 60 * 1000; // 5 分钟无消息则视为空闲
  const HEARTBEAT_INTERVAL = 30_000; // 30 秒心跳

  interface Session {
    transport: SSEServerTransport;
    lastActiveAt: number;
    heartbeat: ReturnType<typeof setInterval>;
    idleTimer: ReturnType<typeof setTimeout>;
  }
  const sessions = new Map<string, Session>();

  /** 关闭并清理指定 session */
  function closeSession(sessionId: string, reason: string) {
    const session = sessions.get(sessionId);
    if (!session) return;
    clearInterval(session.heartbeat);
    clearTimeout(session.idleTimer);
    sessions.delete(sessionId);
    session.transport.close().catch(() => {});
    console.log(`[MCP] Session ${reason}: ${sessionId}, remaining: ${sessions.size}`);
  }

  /** 重置空闲计时器，超时后主动断开连接 */
  function resetIdleTimer(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session) return;
    clearTimeout(session.idleTimer);
    session.lastActiveAt = Date.now();
    session.idleTimer = setTimeout(() => {
      closeSession(sessionId, 'idle timeout');
    }, SESSION_IDLE_TIMEOUT);
  }

  // SSE 连接端点
  app.get('/sse', (req, res) => {
    const sseTransport = new SSEServerTransport('/messages', res);
    const server = createMcpServer();
    const { sessionId } = sseTransport;

    // 心跳保活，防止反向代理/网关因超时断开长连接
    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        closeSession(sessionId, 'heartbeat write error');
      }
    }, HEARTBEAT_INTERVAL);

    // 空闲超时计时器
    const idleTimer = setTimeout(() => {
      closeSession(sessionId, 'idle timeout');
    }, SESSION_IDLE_TIMEOUT);

    sessions.set(sessionId, {
      transport: sseTransport,
      lastActiveAt: Date.now(),
      heartbeat,
      idleTimer,
    });

    console.log(`[MCP] Session created: ${sessionId}, total: ${sessions.size}`);

    // 连接关闭清理（客户端主动断开时触发）
    res.on('close', () => {
      closeSession(sessionId, 'closed by client');
    });

    server.connect(sseTransport).catch((error) => {
      // 工厂函数(可被测试直接调用)中不调用 process.exit,避免测试进程被静默杀死;
      // 仅记录、清理会话并结束响应,交由上层(连接已断)自然收敛。
      console.error('[MCP] Failed to connect SSE transport:', error);
      closeSession(sessionId, 'connect error');
      try {
        res.end();
      } catch {
        // 响应可能已关闭,忽略
      }
    });
  });

  // 消息端点
  app.post('/messages', (req, res) => {
    const sessionId = req.query.sessionId as string;
    const session = sessions.get(sessionId);
    if (session) {
      // 收到消息，重置空闲计时器
      resetIdleTimer(sessionId);
      session.transport.handlePostMessage(req, res);
    } else {
      console.warn(`[MCP] Session not found: ${sessionId}, active sessions: ${sessions.size}`);
      res.status(400).json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Session not found. The SSE connection may have been closed. Please reconnect to /sse.',
        },
        id: null,
      });
    }
  });

  // 健康检查端点
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', activeSessions: sessions.size });
  });

  return {
    app,
    closeAllSessions: () => {
      Array.from(sessions.keys()).forEach((id) => closeSession(id, 'server shutdown'));
      sessions.clear();
    },
  };
}

function main() {
  const transport = process.env.TRANSPORT;
  if (transport === 'sse') {
    const port = parsePort(process.env.PORT, 3000);
    const host = resolveBindHost();
    assertBindAllowed(host);
    const { app, closeAllSessions } = createSseApp();

    app.listen(port, host);

    console.log(`Started cls-mcp-server in sse transport on ${host}:${port}.`);

    // 优雅关闭：主动关闭所有 SSE 连接，让客户端感知到断开并触发重连
    const gracefulShutdown = () => {
      console.log('[MCP] Shutting down, closing active SSE sessions...');
      closeAllSessions();
      process.exit(0);
    };
    process.on('SIGTERM', gracefulShutdown);
    process.on('SIGINT', gracefulShutdown);
  } else if (transport === 'http' || transport === 'streamable-http') {
    if (transport === 'streamable-http') {
      console.warn('[MCP] TRANSPORT="streamable-http" is deprecated, please use TRANSPORT="http" instead.');
    }
    assertBindAllowed(resolveBindHost());
    startHttpServer();
  } else {
    const stdioTransport = new StdioServerTransport();
    const server = createMcpServer();
    server
      .connect(stdioTransport)
      .then(() => {
        // MCP stdio 规范要求 stdout 只能承载 JSON-RPC 消息，日志必须走 stderr：
        // https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
        // (官方参考实现 modelcontextprotocol/servers 的 stdio 启动横幅同样使用 console.error)
        // 这里是 info 级提示而非错误，console.error 仅为写入 stderr 的惯用写法。
        console.error('[MCP] Started cls-mcp-server in stdio transport.');
      })
      .catch((error) => {
        console.error('Fatal error in main():', error);
        process.exit(error?.code || 1);
      });
  }
}

if (process.env.NODE_ENV !== 'test') {
  main();
}
