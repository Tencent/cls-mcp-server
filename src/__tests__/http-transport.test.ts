import type { AddressInfo } from 'node:net';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// 复用 log-enhancement-tools.test.ts 的 mock 模式：在 import 业务代码前 mock 掉腾讯云 SDK
let createHttpApp: typeof import('../index.js')['createHttpApp'];
let parsePort: typeof import('../index.js')['parsePort'];

// 全文件共用一个 server,避免反复 listen/close 触发 Node fetch 的 keep-alive 连接池 race
let baseUrl = '';
let stopServer: () => Promise<void> = async () => {};

beforeAll(async () => {
  vi.doMock('tencentcloud-sdk-nodejs-cls', () => {
    const MockClient = function () {
      return {
        DescribeIndex: vi.fn(),
        DescribeLogHistogram: vi.fn(),
        SearchLog: vi.fn(),
        DescribeLogContext: vi.fn(),
        DescribeTopics: vi.fn(),
        DescribeLogsets: vi.fn(),
        QueryMetric: vi.fn(),
        QueryRangeMetric: vi.fn(),
        DescribeAlarms: vi.fn(),
        DescribeAlertRecordHistory: vi.fn(),
        GetAlarmLog: vi.fn(),
        DescribeAlarmNotices: vi.fn(),
        DescribeAlarmShields: vi.fn(),
        DescribeNoticeContents: vi.fn(),
        DescribeWebCallbacks: vi.fn(),
        request: vi.fn(),
        sdkVersion: '',
      };
    };
    return { cls: { v20201016: { Client: MockClient } } };
  });
  vi.doMock('tencentcloud-sdk-nodejs-region', () => {
    const MockClient = function () {
      return {
        DescribeRegions: vi.fn().mockResolvedValue({ RegionSet: [] }),
        sdkVersion: '',
      };
    };
    return { region: { v20220627: { Client: MockClient } } };
  });

  const mod = await import('../index.js');
  createHttpApp = mod.createHttpApp;
  parsePort = mod.parsePort;

  // 启动一个监听随机端口的 server,所有测试共享。
  // listen(0) 让 OS 分配端口,避免 CI 端口冲突。
  const app = createHttpApp();
  const httpServer = app.listen(0);
  await new Promise<void>((resolve) => httpServer.once('listening', resolve));
  const { port } = httpServer.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  stopServer = () =>
    new Promise<void>((resolve) => {
      httpServer.closeAllConnections();
      httpServer.close(() => resolve());
    });
});

afterAll(async () => {
  await stopServer();
});

// ==================== parsePort ====================

describe('parsePort', () => {
  it('undefined / 空字符串回退到 fallback', () => {
    expect(parsePort(undefined, 3000)).toBe(3000);
    expect(parsePort('', 3000)).toBe(3000);
  });

  it('合法整数原样返回', () => {
    expect(parsePort('8080', 3000)).toBe(8080);
    expect(parsePort('1', 3000)).toBe(1);
    expect(parsePort('65535', 3000)).toBe(65535);
  });

  it('非数字 / 越界 / 浮点数回退到 fallback', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parsePort('abc', 3000)).toBe(3000);
    expect(parsePort('0', 3000)).toBe(3000);
    expect(parsePort('-1', 3000)).toBe(3000);
    expect(parsePort('65536', 3000)).toBe(3000);
    expect(parsePort('80.5', 3000)).toBe(3000);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

// ==================== HTTP 路由层 ====================

describe('HTTP transport - 健康检查与 405', () => {
  it('GET /health 返回 ok', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'ok' });
  });

  it('GET /mcp 返回 405 + JSON-RPC envelope', async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: 'GET' });
    expect(res.status).toBe(405);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error?.code).toBe(-32000);
    expect(typeof body.error?.message).toBe('string');
  });

  it('DELETE /mcp 返回 405 + JSON-RPC envelope', async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: 'DELETE' });
    expect(res.status).toBe(405);
    const body = await res.json();
    expect(body.error?.code).toBe(-32000);
  });

  it('POST /mcp 超过 4mb body 返回 413', { timeout: 30_000 }, async () => {
    // express.json 默认对超限 body 抛 PayloadTooLargeError -> 413
    const big = 'x'.repeat(5 * 1024 * 1024);
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { big } }),
    });
    expect(res.status).toBe(413);
    // 兜底错误处理返回 JSON-RPC envelope,不泄露堆栈与本机路径
    expect(res.headers.get('content-type')).toContain('application/json');
    const text = await res.text();
    expect(text).not.toMatch(/PayloadTooLargeError|node_modules|\bat\s/);
    const body = JSON.parse(text);
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error?.code).toBe(-32600);
  });

  it('POST /mcp 非法 JSON body 返回 400 + JSON-RPC Parse error', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{not json',
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toMatch(/SyntaxError|node_modules|\bat\s/);
    const body = JSON.parse(text);
    expect(body.error?.code).toBe(-32700);
  });
});

// ==================== MCP 协议链路 ====================

async function newConnectedClient(name = 'http-test-client'): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  return client;
}

describe('HTTP transport - MCP 协议链路', () => {
  it('initialize + tools/list 拿到工具清单', async () => {
    const client = await newConnectedClient();
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      // ConvertTimeStringToTimestamp 不依赖外部 SDK,最稳
      const names = tools.map((t) => t.name);
      expect(names).toContain('ConvertTimeStringToTimestamp');
    } finally {
      await client.close().catch(() => {});
    }
  });

  it('callTool 链路 — ConvertTimeStringToTimestamp 正常返回', async () => {
    const client = await newConnectedClient();
    try {
      const result = await client.callTool({
        name: 'ConvertTimeStringToTimestamp',
        arguments: { timeString: '2024-01-01T00:00:00.000+08:00' },
      });
      expect(result.isError).toBeFalsy();
      const { text } = (result.content as { text: string }[])[0];
      // 该工具默认返回毫秒级时间戳的 JSON
      expect(text).toMatch(/\d+/);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it('参数校验失败时通过 JSON-RPC error 返回,而非 HTTP 500', async () => {
    const client = await newConnectedClient();
    try {
      // ConvertTimeStringToTimestamp 不传 timeString,应该走 zod 校验失败路径,
      // SDK 会把它包装成 isError=true 的 CallToolResult,而非 HTTP 层错误
      const result = await client.callTool({
        name: 'ConvertTimeStringToTimestamp',
        arguments: {},
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close().catch(() => {});
    }
  });
});

// ==================== 资源释放 ====================

describe('HTTP transport - 资源释放', () => {
  it('多次连接断开不会触发 unhandledRejection', { timeout: 15_000 }, async () => {
    // res.on('close') 回调会在响应结束时触发 streamTransport.close + server.close,
    // 若内部抛错会污染 unhandledRejection。这里串行跑 3 次,确认无泄漏。
    const unhandled: unknown[] = [];
    const handler = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', handler);

    try {
      for (let i = 0; i < 3; i++) {
        const client = await newConnectedClient(`leak-check-${i}`);
        await client.listTools();
        await client.close();
      }
      // 给事件循环一拍,让 res.on('close') 回调完成
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', handler);
    }
  });
});

// ==================== Bearer Token 鉴权 ====================

describe('HTTP transport - Bearer Token 鉴权', () => {
  const AUTH_TOKEN = 'test-secret-token';
  let authBaseUrl = '';
  let stopAuthServer: () => Promise<void> = async () => {};
  let prevToken: string | undefined;

  beforeAll(async () => {
    // 保存并注入 token,createAuthMiddleware 会在创建 app 时读取该环境变量
    prevToken = process.env.MCP_AUTH_TOKEN;
    process.env.MCP_AUTH_TOKEN = AUTH_TOKEN;
    const app = createHttpApp();
    const httpServer = app.listen(0);
    await new Promise<void>((resolve) => httpServer.once('listening', resolve));
    const { port } = httpServer.address() as AddressInfo;
    authBaseUrl = `http://127.0.0.1:${port}`;
    stopAuthServer = () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      });
  });

  afterAll(async () => {
    await stopAuthServer();
    // 还原环境变量,避免污染其他用例
    if (prevToken === undefined) delete process.env.MCP_AUTH_TOKEN;
    else process.env.MCP_AUTH_TOKEN = prevToken;
  });

  const initBody = () =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });

  it('/health 无需 token 即可访问', async () => {
    const res = await fetch(`${authBaseUrl}/health`);
    expect(res.status).toBe(200);
  });

  it('无 Authorization 头访问 /mcp 返回 401', async () => {
    const res = await fetch(`${authBaseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: initBody(),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('错误的 token 返回 401', async () => {
    const res = await fetch(`${authBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer wrong-token',
      },
      body: initBody(),
    });
    expect(res.status).toBe(401);
  });

  it('正确的 token 返回 HTTP 200', async () => {
    const res = await fetch(`${authBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${AUTH_TOKEN}`,
      },
      body: initBody(),
    });
    expect(res.status).toBe(200);
  });

  it('未知路径同样被全局鉴权拦截(无 token 返回 401)', async () => {
    const res = await fetch(`${authBaseUrl}/not-a-real-route`, { method: 'GET' });
    expect(res.status).toBe(401);
  });
});

// ==================== SSE 传输 ====================

describe('SSE transport', () => {
  let createSseApp: typeof import('../index.js')['createSseApp'];
  let sseServer: import('node:http').Server;
  let sseBaseUrl = '';
  let closeAllSessions: () => void;

  beforeAll(async () => {
    const mod = await import('../index.js');
    createSseApp = mod.createSseApp;
    // 本 suite 验证不启用鉴权时的行为:显式清空 token,消除对其他 suite 执行顺序的依赖
    delete process.env.MCP_AUTH_TOKEN;
    const { app, closeAllSessions: close } = createSseApp();
    closeAllSessions = close;
    sseServer = app.listen(0);
    await new Promise<void>((resolve) => sseServer.once('listening', resolve));
    const { port } = sseServer.address() as AddressInfo;
    sseBaseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    closeAllSessions();
    await new Promise<void>((resolve) => {
      sseServer.closeAllConnections();
      sseServer.close(() => resolve());
    });
  });

  it('GET /health 返回 ok 且包含 activeSessions', async () => {
    const res = await fetch(`${sseBaseUrl}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.activeSessions).toBe('number');
  });

  it('未知 sessionId 的 POST /messages 返回 400 + JSON-RPC envelope', async () => {
    const res = await fetch(`${sseBaseUrl}/messages?sessionId=does-not-exist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error?.code).toBe(-32000);
  });

  it('通过 SDK SSEClientTransport 完成 initialize + tools/list', async () => {
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    const transport = new SSEClientTransport(new URL(`${sseBaseUrl}/sse`));
    const client = new Client({ name: 'sse-test-client', version: '1.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      const names = tools.map((t) => t.name);
      expect(names).toContain('ConvertTimeStringToTimestamp');
    } finally {
      await client.close().catch(() => {});
    }
  });
});

// ==================== SSE 传输 - Bearer Token 鉴权 ====================
// 用真实含 /sse、/messages 路由的 createSseApp 验证鉴权,避免"打错 app"的假覆盖。

describe('SSE transport - Bearer Token 鉴权', () => {
  const AUTH_TOKEN = 'sse-secret-token';
  let createSseApp: typeof import('../index.js')['createSseApp'];
  let sseServer: import('node:http').Server;
  let sseAuthBaseUrl = '';
  let closeAllSessions: () => void;
  let prevToken: string | undefined;

  beforeAll(async () => {
    const mod = await import('../index.js');
    createSseApp = mod.createSseApp;
    prevToken = process.env.MCP_AUTH_TOKEN;
    process.env.MCP_AUTH_TOKEN = AUTH_TOKEN;
    const { app, closeAllSessions: close } = createSseApp();
    closeAllSessions = close;
    sseServer = app.listen(0);
    await new Promise<void>((resolve) => sseServer.once('listening', resolve));
    const { port } = sseServer.address() as AddressInfo;
    sseAuthBaseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    closeAllSessions();
    await new Promise<void>((resolve) => {
      sseServer.closeAllConnections();
      sseServer.close(() => resolve());
    });
    if (prevToken === undefined) delete process.env.MCP_AUTH_TOKEN;
    else process.env.MCP_AUTH_TOKEN = prevToken;
  });

  it('/health 无需 token 即可访问', async () => {
    const res = await fetch(`${sseAuthBaseUrl}/health`);
    expect(res.status).toBe(200);
  });

  it('无 token 访问 /sse 返回 401', async () => {
    const res = await fetch(`${sseAuthBaseUrl}/sse`, { method: 'GET' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('无 token 访问 /messages 返回 401', async () => {
    const res = await fetch(`${sseAuthBaseUrl}/messages?sessionId=x`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res.status).toBe(401);
  });

  it('带 token 可通过鉴权建立 SSE 连接(非 401)', { timeout: 15_000 }, async () => {
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    // SSEClientTransport 会把 requestInit.headers 同时用于 GET /sse 与 POST /messages
    const transport = new SSEClientTransport(new URL(`${sseAuthBaseUrl}/sse`), {
      requestInit: { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } },
    });
    const client = new Client({ name: 'sse-auth-client', version: '1.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
    } finally {
      await client.close().catch(() => {});
    }
  });
});

// ==================== Origin 校验(MCP_ALLOWED_ORIGINS) ====================

const originInitBody = () =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  });

describe('parseAllowedOrigins', () => {
  it('未配置时为空集合', async () => {
    const { parseAllowedOrigins } = await import('../index.js');
    expect(parseAllowedOrigins(undefined).size).toBe(0);
    expect(parseAllowedOrigins(' , ').size).toBe(0);
  });

  it('规范化为 URL.origin,忽略非法条目', async () => {
    const { parseAllowedOrigins } = await import('../index.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const origins = parseAllowedOrigins(' https://App.Example.com/path , http://localhost:5173, not-a-url ');
    expect([...origins]).toEqual(['https://app.example.com', 'http://localhost:5173']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('Origin 校验 - 默认关闭', () => {
  it('未配置 MCP_ALLOWED_ORIGINS 时任意 Origin 均放行', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        origin: 'http://any.example',
      },
      body: originInitBody(),
    });
    expect(res.status).toBe(200);
  });
});

describe('Origin 校验 - 配置 MCP_ALLOWED_ORIGINS', () => {
  const ALLOWED = 'https://app.example.com';
  let httpUrl = '';
  let sseUrl = '';
  let servers: import('node:http').Server[] = [];
  let closeSseSessions: () => void = () => {};
  let prevOrigins: string | undefined;

  beforeAll(async () => {
    const mod = await import('../index.js');
    // 中间件在创建 app 时读取该环境变量
    prevOrigins = process.env.MCP_ALLOWED_ORIGINS;
    process.env.MCP_ALLOWED_ORIGINS = ALLOWED;

    const httpServer = mod.createHttpApp().listen(0);
    const sse = mod.createSseApp();
    closeSseSessions = sse.closeAllSessions;
    const sseServer = sse.app.listen(0);
    servers = [httpServer, sseServer];
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.once('listening', resolve))));
    httpUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    sseUrl = `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    closeSseSessions();
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            s.closeAllConnections();
            s.close(() => resolve());
          }),
      ),
    );
    if (prevOrigins === undefined) delete process.env.MCP_ALLOWED_ORIGINS;
    else process.env.MCP_ALLOWED_ORIGINS = prevOrigins;
  });

  const postMcp = (headers: Record<string, string>) =>
    fetch(`${httpUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: originInitBody(),
    });

  it('白名单内的 Origin 放行', async () => {
    expect((await postMcp({ origin: ALLOWED })).status).toBe(200);
  });

  it('不带 Origin(非浏览器客户端)放行', async () => {
    expect((await postMcp({})).status).toBe(200);
  });

  it('不在白名单的 Origin 返回 403 + JSON-RPC envelope', async () => {
    const res = await postMcp({ origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error?.code).toBe(-32000);
  });

  it('端口或协议不同视为不同 Origin', async () => {
    expect((await postMcp({ origin: 'http://app.example.com' })).status).toBe(403);
    expect((await postMcp({ origin: 'https://app.example.com:8443' })).status).toBe(403);
  });

  it('非法 Origin(如 "null")返回 403', async () => {
    expect((await postMcp({ origin: 'null' })).status).toBe(403);
  });

  it('/health 不受 Origin 校验影响', async () => {
    const res = await fetch(`${httpUrl}/health`, { headers: { origin: 'https://evil.example' } });
    expect(res.status).toBe(200);
  });

  it('SSE: 不在白名单的 Origin 访问 /sse 与 /messages 返回 403', async () => {
    const sse = await fetch(`${sseUrl}/sse`, { headers: { origin: 'https://evil.example' } });
    expect(sse.status).toBe(403);
    const msg = await fetch(`${sseUrl}/messages?sessionId=x`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(msg.status).toBe(403);
  });

  it('SSE: 白名单内的 Origin 走正常逻辑(未知 session 返回 400)', async () => {
    const msg = await fetch(`${sseUrl}/messages?sessionId=x`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ALLOWED },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(msg.status).toBe(400);
  });
});
