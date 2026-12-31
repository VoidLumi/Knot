import type { BiliPayload, CreateResult, ExtSettings, YouTubeQuality } from './types';

export const DEFAULT_SERVER = 'http://127.0.0.1:22333';

/** 配置端口不可用时，最多向后探测的端口数。 */
export const MAX_PORT_SCAN = 128;

const SETTINGS_KEY = 'settings';
const PROBE_TIMEOUT_MS = 800;

export async function loadSettings(): Promise<ExtSettings> {
  const stored = (await browser.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as
    | ExtSettings
    | undefined;
  return { serverBase: stored?.serverBase || DEFAULT_SERVER };
}

export async function saveSettings(settings: ExtSettings): Promise<void> {
  await browser.storage.local.set({ [SETTINGS_KEY]: settings });
}

/** 规整用户输入的服务器地址：补协议头、去尾部斜杠。 */
export function normalizeBase(input: string): string {
  let base = input.trim().replace(/\/+$/, '');
  if (base && !/^https?:\/\//i.test(base)) base = 'http://' + base;
  return base;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function baseWithPort(u: URL, port: number): string {
  const next = new URL(u.toString());
  next.port = String(port);
  return next.toString().replace(/\/+$/, '');
}

/** 探测一个地址是否为本机 Knot 服务（校验 JSON 与 ok/service 字段）。 */
export async function probeKnot(serverBase: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const res = await fetch(`${serverBase}/api/ping`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('application/json')) return false;
    const data = (await res.json().catch(() => null)) as { ok?: boolean; service?: string } | null;
    if (data?.ok !== true) return false;
    // 兼容尚未带 service 字段的旧版 Knot；带了就必须是 knot。
    return !data.service || data.service === 'knot';
  } catch {
    return false;
  }
}

/** 找到实际可用的 Knot 地址：先试配置地址，失败后对回环地址逐个 +1 探测。
 *  服务端也会按同样规则顺延端口，两边因此无需手动同步。 */
export async function resolveServerBase(preferred: string): Promise<string> {
  const base = normalizeBase(preferred);
  if (await probeKnot(base)) return base;

  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error('Knot 地址无效，请检查插件设置');
  }
  if (!u.port || !isLoopbackHost(u.hostname)) {
    throw new Error('无法连接 Knot，请确认应用已运行且地址正确');
  }
  const start = Number(u.port);
  if (!Number.isInteger(start) || start < 1) {
    throw new Error('Knot 地址无效，请检查插件设置');
  }
  const end = Math.min(65535, start + MAX_PORT_SCAN);
  for (let port = start + 1; port <= end; port++) {
    const candidate = baseWithPort(u, port);
    if (await probeKnot(candidate)) return candidate;
  }
  throw new Error(
    `无法连接 Knot（已尝试端口 ${start}-${end}），请确认应用已运行且地址正确`,
  );
}

/** 连通检测；失败抛出可直接展示的中文错误。 */
export async function ping(serverBase: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${serverBase}/api/ping`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    throw new Error('无法连接 Knot，请确认应用已运行且地址正确');
  }
  if (!res.ok) throw new Error(`Knot 返回异常（HTTP ${res.status}）`);
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('application/json')
    ? ((await res.json().catch(() => null)) as { ok?: boolean; service?: string } | null)
    : null;
  if (!data || data.ok !== true || (data.service && data.service !== 'knot')) {
    throw new Error('Knot 返回异常（端口可能被其他程序占用，返回的不是 Knot 服务）');
  }
}

/** /api/create 的请求体（对齐后端 extCreateRequest）。 */
export interface CreateBody {
  url?: string;
  name?: string;
  format?: string;
  referer?: string;
  cookie?: string;
  userAgent?: string;
  bili?: BiliPayload;
  qualityId?: number;
}

/** 创建下载任务；失败抛出可直接展示的中文错误。 */
export async function createOnKnot(
  serverBase: string,
  body: CreateBody,
): Promise<CreateResult> {
  let res: Response;
  try {
    res = await fetch(`${serverBase}/api/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Knot-Client': 'browser-extension' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('无法连接 Knot，请确认应用已运行且地址正确');
  }
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('application/json')
    ? ((await res.json().catch(() => null)) as CreateResult | null)
    : null;
  if (!res.ok || !data?.ok) {
    if (data?.error) throw new Error(data.error);
    if (res.ok && !type.includes('application/json')) {
      throw new Error('Knot 返回异常（端口可能被其他程序占用，返回的不是 Knot API）');
    }
    throw new Error(`Knot 返回异常（HTTP ${res.status}）`);
  }
  return data;
}

/** /api/youtube/resolve 的响应（对齐后端 YouTubeInfo）。 */
export interface YouTubeInfo {
  title: string;
  /** 秒，0 = 未知。 */
  duration: number;
  qualities: YouTubeQuality[];
}

/** 解析 YouTube 视频信息（画质清单）；失败抛出可直接展示的中文错误。
 * 解析在 Knot 侧跑 yt-dlp，首次使用会先自动获取二进制，耗时可能较长。 */
export async function resolveYouTube(serverBase: string, url: string): Promise<YouTubeInfo> {
  let res: Response;
  try {
    res = await fetch(`${serverBase}/api/youtube/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Knot-Client': 'browser-extension' },
      body: JSON.stringify({ url }),
    });
  } catch {
    throw new Error('无法连接 Knot，请确认应用已运行且地址正确');
  }
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('application/json')
    ? ((await res.json().catch(() => null)) as
        | { ok: boolean; error?: string; info?: YouTubeInfo }
        | null)
    : null;
  if (!res.ok || !data?.ok || !data.info) {
    if (data?.error) throw new Error(data.error);
    if (res.ok && !type.includes('application/json')) {
      throw new Error('Knot 返回异常（端口可能被其他程序占用，返回的不是 Knot API）');
    }
    throw new Error(`Knot 返回异常（HTTP ${res.status}）`);
  }
  return data.info;
}
