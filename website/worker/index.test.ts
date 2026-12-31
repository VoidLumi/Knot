import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import worker, { clearReleaseCache, updateTagForFile } from "./index";

interface FetchCall {
  url: string;
  method: string;
  range: string | null;
}

const env = {
  ASSETS: {
    fetch: async () => new Response("assets", { status: 200 }),
  },
};

const LATEST_PAGE = "https://github.com/VoidLumi/Knot/releases/latest";
const EXPANDED = (tag: string) =>
  `https://github.com/VoidLumi/Knot/releases/expanded_assets/${encodeURIComponent(tag)}`;
const ASSET = (tag: string, name: string) =>
  `https://github.com/VoidLumi/Knot/releases/download/${tag}/${name}`;

/** 模拟 GitHub:releases/latest 重定向到 tag,expanded_assets 列出资产,资产按名返回内容。 */
function mockGitHub(options: {
  tag: string;
  assets: Record<string, { body?: string; bytes?: Uint8Array; range?: boolean }>;
  calls: FetchCall[];
  failRelease?: boolean;
}) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    options.calls.push({ url, method, range: headers.get("Range") });

    if (url === LATEST_PAGE) {
      if (options.failRelease) {
        return new Response("upstream down", { status: 502 });
      }
      return new Response(null, {
        status: 301,
        headers: { Location: `https://github.com/VoidLumi/Knot/releases/tag/${options.tag}` },
      });
    }
    if (url === EXPANDED(options.tag)) {
      const links = Object.keys(options.assets)
        .map(
          (name) => `<a href="/VoidLumi/Knot/releases/download/${options.tag}/${name}">${name}</a>`,
        )
        .join("\n");
      return new Response(`<div>${links}</div>`, { status: 200 });
    }
    for (const [name, asset] of Object.entries(options.assets)) {
      // 资产按文件名匹配任意 tag:历史版本归档会直取旧 tag 的 release。
      if (
        url.startsWith("https://github.com/VoidLumi/Knot/releases/download/") &&
        url.endsWith(`/${name}`)
      ) {
        return serve(asset, method, headers.get("Range"));
      }
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function serve(
  asset: { body?: string; bytes?: Uint8Array; range?: boolean },
  method: string,
  range: string | null,
): Response {
  const data = asset.bytes ?? new TextEncoder().encode(asset.body ?? "");
  const total = data.byteLength;
  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
  };
  if (method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(total) },
    });
  }
  if (range && asset.range) {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      return new Response("bad range", { status: 416 });
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), total - 1);
    const chunk = data.slice(start, end + 1);
    return new Response(chunk, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Length": String(chunk.byteLength),
        "Content-Range": `bytes ${start}-${end}/${total}`,
      },
    });
  }
  return new Response(data as unknown as BodyInit, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(total) },
  });
}

function get(path: string, init?: RequestInit): Request {
  return new Request(`https://knot.zzzvoid.com${path}`, init);
}

beforeEach(() => {
  clearReleaseCache();
});

afterEach(() => {
  clearReleaseCache();
});

describe("updateTagForFile", () => {
  test("归档按自身版本定位 release", () => {
    expect(updateTagForFile("knot-0.2.1-windows-amd64.tar.gz")).toBe("v0.2.1");
    expect(updateTagForFile("knot-0.2.2-darwin-universal.tar.gz")).toBe("v0.2.2");
  });

  test("delta 按目标版本定位 release", () => {
    expect(updateTagForFile("knot-0.2.1-to-0.2.2-windows-amd64.delta")).toBe("v0.2.2");
    expect(updateTagForFile("knot-0.2.2-to-0.2.3-windows-arm64.delta")).toBe("v0.2.3");
  });

  test("manifest 与其他文件名不按版本直取", () => {
    expect(updateTagForFile("update-windows-amd64.json")).toBeNull();
    expect(updateTagForFile("SHA256SUMS.txt")).toBeNull();
    expect(updateTagForFile("knot-setup-0.2.2-amd64.exe")).toBeNull();
    expect(updateTagForFile("knot-0.2.2-windows-amd64-portable.zip")).toBeNull();
  });
});

describe("GET /update/<manifest>", () => {
  test("从最新 release 取 manifest,短缓存", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({
      tag: "v0.2.2",
      assets: {
        "update-windows-amd64.json": { body: '{"version":"0.2.2"}' },
        "knot-0.2.2-windows-amd64.tar.gz": { body: "archive" },
      },
      calls,
    });

    const res = await worker.fetch(get("/update/update-windows-amd64.json"), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"version":"0.2.2"}');
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(calls.some((c) => c.url === LATEST_PAGE)).toBe(true);
    expect(calls.some((c) => c.url === ASSET("v0.2.2", "update-windows-amd64.json"))).toBe(true);
  });

  test("最新 release 没有 manifest 时返回 404", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({
      tag: "v0.2.1",
      assets: { "knot-setup-0.2.1-amd64.exe": { body: "setup" } },
      calls,
    });

    const res = await worker.fetch(get("/update/update-windows-amd64.json"), env);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "update file not found" });
  });

  test("上游解析失败返回 503 而不是 404", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({ tag: "v0.2.2", assets: {}, calls, failRelease: true });

    const res = await worker.fetch(get("/update/update-windows-amd64.json"), env);
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("GET /update/<归档或 delta>", () => {
  test("历史版本归档按文件名里的版本直取对应 tag,不依赖 latest", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({
      tag: "v0.2.3",
      assets: {
        "update-windows-amd64.json": { body: '{"version":"0.2.3"}' },
        "knot-0.2.2-windows-amd64.tar.gz": { body: "old-archive" },
      },
      calls,
    });

    const res = await worker.fetch(get("/update/knot-0.2.2-windows-amd64.tar.gz"), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("old-archive");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ASSET("v0.2.2", "knot-0.2.2-windows-amd64.tar.gz"));
  });

  test("delta 直取目标版本所在 release", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({
      tag: "v0.2.3",
      assets: { "knot-0.2.2-to-0.2.3-windows-amd64.delta": { body: "delta-bytes" } },
      calls,
    });

    const res = await worker.fetch(get("/update/knot-0.2.2-to-0.2.3-windows-amd64.delta"), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("delta-bytes");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ASSET("v0.2.3", "knot-0.2.2-to-0.2.3-windows-amd64.delta"));
  });

  test("HEAD 透传并返回大小与 Range 支持", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({
      tag: "v0.2.2",
      assets: { "knot-0.2.2-windows-amd64.tar.gz": { bytes: new Uint8Array(1024) } },
      calls,
    });

    const res = await worker.fetch(
      get("/update/knot-0.2.2-windows-amd64.tar.gz", { method: "HEAD" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("1024");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(calls[0].method).toBe("HEAD");
  });

  test("Range 透传,返回 206 与 Content-Range", async () => {
    const calls: FetchCall[] = [];
    const bytes = new TextEncoder().encode("0123456789");
    mockGitHub({
      tag: "v0.2.2",
      assets: { "knot-0.2.2-windows-amd64.tar.gz": { bytes, range: true } },
      calls,
    });

    const res = await worker.fetch(
      get("/update/knot-0.2.2-windows-amd64.tar.gz", { headers: { Range: "bytes=2-5" } }),
      env,
    );
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("2345");
    expect(res.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(calls[0].range).toBe("bytes=2-5");
  });

  test("不存在的版本文件返回 404", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({ tag: "v0.2.2", assets: {}, calls });

    const res = await worker.fetch(get("/update/knot-0.2.0-windows-amd64.tar.gz"), env);
    expect(res.status).toBe(404);
  });

  test("非法文件名直接 404", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({ tag: "v0.2.2", assets: {}, calls });

    for (const name of ["..%2Fsecret", "a%2Fb", "update-windows-amd64.json%00"]) {
      const res = await worker.fetch(get(`/update/${name}`), env);
      expect(res.status).toBe(404);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("下载路由仍然按最新 release 解析", () => {
  test("/download/latest/info 返回最新版本与资产", async () => {
    const calls: FetchCall[] = [];
    mockGitHub({
      tag: "v0.2.2",
      assets: {
        "knot-setup-0.2.2-amd64.exe": { body: "setup" },
        "knot-0.2.2-windows-amd64-portable.zip": { body: "portable" },
      },
      calls,
    });

    const res = await worker.fetch(get("/download/latest/info"), env);
    expect(res.status).toBe(200);
    const info = (await res.json()) as { version: string; tag: string; assets: { name: string }[] };
    expect(info.version).toBe("0.2.2");
    expect(info.tag).toBe("v0.2.2");
    expect(info.assets.map((a) => a.name)).toContain("knot-setup-0.2.2-amd64.exe");
  });
});
