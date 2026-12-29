import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// 复用 log-enhancement-tools.test.ts 的 mock 模式：在 import 业务代码前 mock 掉腾讯云 SDK
let createHttpApp: typeof import('../index.js')['createHttpApp'];
let parsePort: typeof import('../index.js')['parsePort'];
let resolveBindHost: typeof import('../index.js')['resolveBindHost'];
let startHttpServer: typeof import('../index.js')['startHttpServer'];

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
  resolveBindHost = mod.resolveBindHost;
  startHttpServer = mod.startHttpServer;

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

// ==================== 绑定地址与 Host / Origin 校验 ====================

describe('resolveBindHost', () => {
  it('默认绑定 loopback', () => {
    expect(resolveBindHost(undefined)).toBe('127.0.0.1');
    expect(resolveBindHost('')).toBe('127.0.0.1');
    expect(resolveBindHost('   ')).toBe('127.0.0.1');
  });

  it('显式 HOST 原样使用(去空白)', () => {
    expect(resolveBindHost('0.0.0.0')).toBe('0.0.0.0');
    expect(resolveBindHost(' 192.168.1.10 ')).toBe('192.168.1.10');
  });
});

// Node fetch(undici)不允许覆盖 Host 头,Host 校验用例改用原生 http.request 显式发送。
function rawRequest(
  method: 'GET' | 'POST',
  port: number,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const validationInitBody = () =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  });

function postMcp(headers: Record<string, string>) {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: validationInitBody(),
  });
}

describe('HTTP transport - Host / Origin 校验', () => {
  it('无 Origin 且 Host 为 loopback 时正常处理', async () => {
    const res = await postMcp({});
    expect(res.status).toBe(200);
  });

  it('非法 Origin 返回 403 + JSON-RPC envelope', async () => {
    const res = await postMcp({ origin: 'http://evil.example' });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error?.code).toBe(-32000);
    expect(body.error?.message).toContain('Origin');
  });

  it('合法 loopback Origin 放行', async () => {
    const res = await postMcp({ origin: 'http://localhost:3000' });
    expect(res.status).toBe(200);
  });

  it('非 http(s) 协议的 Origin 返回 403', async () => {
    const res = await postMcp({ origin: 'null' });
    expect(res.status).toBe(403);
  });

  it('非法 Host(DNS rebinding)返回 403', async () => {
    const port = Number(new URL(baseUrl).port);
    const res = await rawRequest('POST', port, '/mcp', { host: 'evil.example' }, validationInitBody());
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error?.message).toContain('Host');
  });

  it('/health 不受 Host / Origin 校验影响', async () => {
    const port = Number(new URL(baseUrl).port);
    const res = await rawRequest('GET', port, '/health', {
      host: 'evil.example',
      origin: 'http://evil.example',
    });
    expect(res.status).toBe(200);
  });

  it('MCP_ALLOWED_HOSTS 显式放行 Host 与 Origin', async () => {
    const prev = process.env.MCP_ALLOWED_HOSTS;
    process.env.MCP_ALLOWED_HOSTS = 'trusted.example';
    try {
      expect(
        (
          await rawRequest(
            'POST',
            Number(new URL(baseUrl).port),
            '/mcp',
            { host: 'trusted.example' },
            validationInitBody(),
          )
        ).status,
      ).toBe(200);
      expect((await postMcp({ origin: 'http://trusted.example' })).status).toBe(200);
      expect((await postMcp({ origin: 'http://evil.example' })).status).toBe(403);
    } finally {
      if (prev === undefined) delete process.env.MCP_ALLOWED_HOSTS;
      else process.env.MCP_ALLOWED_HOSTS = prev;
    }
  });
});

describe('SSE transport - Host / Origin 校验', () => {
  let createSseApp: typeof import('../index.js')['createSseApp'];
  let server: import('node:http').Server;
  let url = '';
  let closeAllSessions: () => void;

  beforeAll(async () => {
    const mod = await import('../index.js');
    createSseApp = mod.createSseApp;
    const built = createSseApp();
    closeAllSessions = built.closeAllSessions;
    server = built.app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    closeAllSessions();
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  });

  const postMessages = (headers: Record<string, string>) =>
    fetch(`${url}/messages?sessionId=does-not-exist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

  it('非法 Host 的 /messages 返回 403', async () => {
    const res = await rawRequest(
      'POST',
      Number(new URL(url).port),
      '/messages?sessionId=does-not-exist',
      { host: 'evil.example' },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    );
    expect(res.status).toBe(403);
  });

  it('非法 Origin 的 /messages 返回 403', async () => {
    const res = await postMessages({ origin: 'http://evil.example' });
    expect(res.status).toBe(403);
  });

  it('合法 Host 的 /messages 走正常 400(未知 session)', async () => {
    const res = await postMessages({});
    expect(res.status).toBe(400);
  });
});

describe('startHttpServer 默认绑定 loopback', () => {
  it('listen 地址为 127.0.0.1', async () => {
    const server = startHttpServer(0, false);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const addr = server.address() as AddressInfo;
      expect(addr.address).toBe('127.0.0.1');
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    }
  });
});
