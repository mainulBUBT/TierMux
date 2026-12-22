

import { spawn, type ChildProcess } from 'child_process';

export interface McpLocalServerConfig {
  type: 'local';
  /** Full argv: [executable, ...args] — exact OpenCode wire format. */
  command: string[];
  environment?: Record<string, string>;
  cwd?: string;
  timeout?: number;
  enabled?: boolean;
}

/** Matches OpenCode's McpOAuthConfig exactly. */
export interface McpOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scope?: string;
  callbackPort?: number;
}

export interface McpRemoteServerConfig {
  type: 'remote';
  url: string;
  headers?: Record<string, string>;
  /** `false` disables OpenCode's OAuth auto-detection for this server. */
  oauth?: McpOAuthConfig | false;
  timeout?: number;
  enabled?: boolean;
}

export type McpServerConfig = McpLocalServerConfig | McpRemoteServerConfig;

/** Upgrade a legacy `tiermux.mcpServers` entry (no `type`, bare `command`, `env`/`disabled`) to
 *  the current schema. Current entries pass through; undefined when neither `command` nor `url`. */
export function normalizeMcpServerConfig(raw: unknown): McpServerConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.type === 'local' || r.type === 'remote') return r as unknown as McpServerConfig;
  if (typeof r.url === 'string') {
    return {
      type: 'remote',
      url: r.url,
      headers: r.headers as Record<string, string> | undefined,
      enabled: !r.disabled,
    };
  }
  if (typeof r.command === 'string' || Array.isArray(r.command)) {
    const command = Array.isArray(r.command) ? r.command as string[] : [r.command as string, ...((r.args as string[] | undefined) ?? [])];
    return {
      type: 'local',
      command,
      environment: (r.environment ?? r.env) as Record<string, string> | undefined,
      cwd: r.cwd as string | undefined,
      enabled: !r.disabled,
    };
  }
  return undefined;
}

/** Per-request bound for both transports. A server that hangs must not hold the turn. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** Common surface for stdio and HTTP MCP clients. */
export interface McpClient {
  readonly name: string;
  tools: McpTool[];
  /** The server's own `instructions` from initialize — how it wants its tools used. */
  instructions?: string;
  start(timeoutMs?: number): Promise<void>;
  callTool(tool: string, args: unknown): Promise<string>;
  dispose(): void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

const PROTOCOL_VERSION = '2024-11-05';

export class McpStdioClient {
  private proc?: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = '';
  private alive = false;
  tools: McpTool[] = [];
  instructions?: string;

  constructor(readonly name: string, private readonly cfg: McpLocalServerConfig) {}

  async start(timeoutMs = 20000): Promise<void> {
    const [command, ...args] = this.cfg.command;
    this.proc = spawn(command ?? '', args, {
      env: { ...process.env, ...(this.cfg.environment ?? {}) },
      cwd: this.cfg.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32', // resolve .cmd shims (npx) on Windows
      // Own process group so dispose() can take the WHOLE tree: `npx server-x` is a wrapper whose
      // real server is a grandchild, and killing only the wrapper left a node process holding the
      // port / the API key alive after the user removed the server (audit 2026-12-22).
      detached: process.platform !== 'win32',
    });
    this.alive = true;
    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on('data', (d: string) => this.onData(d));
    this.proc.stderr?.on('data', () => { /* server logs — ignore */ });
    this.proc.on('exit', () => { this.alive = false; this.failAll(new Error(`${this.name} exited`)); });
    this.proc.on('error', (e) => { this.alive = false; this.failAll(e instanceof Error ? e : new Error(String(e))); });

    const init = (await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'tiermux', version: '0.1.0' },
    }, timeoutMs)) as { instructions?: unknown } | undefined;
    if (typeof init?.instructions === 'string' && init.instructions.trim()) this.instructions = init.instructions.trim();
    this.notify('notifications/initialized', {});

    const res = (await this.request('tools/list', {}, timeoutMs)) as { tools?: McpTool[] };
    this.tools = res?.tools ?? [];
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try { msg = JSON.parse(line); } catch { continue; }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? 'MCP error'));
        else p.resolve(msg.result);
      }

    }
  }

  private send(obj: unknown): void {
    this.proc?.stdin?.write(JSON.stringify(obj) + '\n');
  }
  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }
  private request(method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!this.alive) return Promise.reject(new Error(`${this.name} is not running`));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${this.name}: ${method} timed out`)); }
      }, timeoutMs);
    });
  }
  private failAll(e: Error): void {
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  /** Call a tool and flatten the result content to a string observation. */
  async callTool(tool: string, args: unknown): Promise<string> {
    const res = (await this.request('tools/call', { name: tool, arguments: args ?? {} })) as
      { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
    const text = (res?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
    if (res?.isError) return JSON.stringify({ error: text || 'tool error' });
    return text || JSON.stringify(res ?? {});
  }

  dispose(): void {
    this.alive = false;
    const proc = this.proc;
    if (!proc) return;
    this.proc = undefined;
    // Detached on POSIX, so -pid is the group: SIGTERM the tree, then SIGKILL it.
    try {
      const pgid = process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0 ? -proc.pid : undefined;
      if (pgid) process.kill(pgid, 'SIGTERM'); else proc.kill('SIGTERM');
      setTimeout(() => {
        try { if (pgid) process.kill(pgid, 'SIGKILL'); else proc.kill('SIGKILL'); } catch { /* already gone */ }
      }, 400).unref?.();
    } catch { /* already gone */ }
  }
}

/** Remote MCP client over the streamable-HTTP transport (JSON-RPC via POST). */
export class McpHttpClient implements McpClient {
  private sessionId?: string;
  private nextId = 1;
  tools: McpTool[] = [];
  instructions?: string;

  constructor(readonly name: string, private readonly cfg: Pick<McpRemoteServerConfig, 'url' | 'headers'>) {}

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.cfg.headers ?? {}),
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
    };
  }

  private async rpc(method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    const id = this.nextId++;
    // An unbounded fetch let one hung remote server hold a whole turn (the stdio client has
    // always had a timeout; this one had none).
    const res = await fetch(this.cfg.url, {
      method: 'POST', headers: this.headers(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((e) => { throw new Error(`${this.name}: ${method} ${e instanceof Error && e.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : String(e)}`); });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!res.ok) throw new Error(`${this.name}: ${method} HTTP ${res.status}`);
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream')) return this.readSse(res, id);
    if (ct.includes('application/json')) {
      const data = (await res.json()) as { result?: unknown; error?: { message?: string } };
      if (data.error) throw new Error(data.error.message ?? 'MCP error');
      return data.result;
    }
    return undefined;
  }

  private async readSse(res: Response, id: number): Promise<unknown> {
    const reader = res.body?.getReader();
    if (!reader) return undefined;
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const d = t.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try { msg = JSON.parse(d); } catch { continue; }
        if (msg.id === id) {
          reader.cancel().catch(() => { /* gone */ });
          if (msg.error) throw new Error(msg.error.message ?? 'MCP error');
          return msg.result;
        }
      }
    }
    return undefined;
  }

  async start(): Promise<void> {
    const init = (await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tiermux', version: '0.1.0' } })) as { instructions?: unknown } | undefined;
    if (typeof init?.instructions === 'string' && init.instructions.trim()) this.instructions = init.instructions.trim();

    await fetch(this.cfg.url, { method: 'POST', headers: this.headers(), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }).catch(() => { /* ignore */ });
    const res = (await this.rpc('tools/list', {})) as { tools?: McpTool[] };
    this.tools = res?.tools ?? [];
  }

  async callTool(tool: string, args: unknown): Promise<string> {
    const res = (await this.rpc('tools/call', { name: tool, arguments: args ?? {} })) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
    const text = (res?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
    if (res?.isError) return JSON.stringify({ error: text || 'tool error' });
    return text || JSON.stringify(res ?? {});
  }

  dispose(): void { /* stateless between calls */ }
}
