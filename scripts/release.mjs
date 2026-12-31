#!/usr/bin/env bun
// 发布脚本:校验 CHANGELOG → 同步 mygo.config.ts 版本 → 提交 → 打 tag → 推送。
// 推送 tag 后由 .github/workflows/build.yml 构建、签名、发布 Release,
// 并自动校验官网更新源。
//
// 用法:
//   bun run release 0.2.2             # 正式发布
//   bun run release 0.2.2 --dry-run   # 只校验并打印计划,不改文件/不提交/不推送
//   bun run release 0.2.2 --no-push   # 本地提交并打 tag,不推送
//
// 约定:先写好 CHANGELOG.md 的 `## <version>` 小节并提交(可与代码改动一起),
// 再运行本脚本;版本号唯一真源是 mygo.config.ts,tag 必须与它一致。
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const REPO_URL = "https://github.com/VoidLumi/Knot";
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const positional = args.filter((a) => !a.startsWith("--"));
const version = positional[0];
const dryRun = flags.has("--dry-run");
const noPush = flags.has("--no-push");

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

for (const flag of flags) {
  if (flag !== "--dry-run" && flag !== "--no-push") {
    fail(`未知参数 ${flag}`);
  }
}
if (positional.length !== 1 || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version ?? "")) {
  fail("用法: bun run release <x.y.z> [--dry-run] [--no-push]");
}

function git(args, { inherit = false } = {}) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const detail = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
    fail(`git ${args.join(" ")} 失败${detail ? `:\n${detail}` : ""}`);
  }
}

function hasChangelogSection(text, v) {
  const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^## \\[?${escaped}\\]?[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m");
  const match = re.exec(text.replace(/\r\n/g, "\n"));
  return Boolean(match && match[1].trim());
}

// 1. 校验 CHANGELOG 小节
const changelog = readFileSync("CHANGELOG.md", "utf8");
if (!hasChangelogSection(changelog, version)) {
  fail(`CHANGELOG.md 缺少非空的 "## ${version}" 小节;先补更新说明再发布`);
}
console.log(`✓ CHANGELOG.md 已有 ${version} 更新说明`);

// 2. 校验工作区干净
const status = git(["status", "--porcelain"]).trim();
if (status) {
  fail(`工作区有未提交改动,请先提交(包括 CHANGELOG.md 的 ${version} 小节):\n${status}`);
}

// 3. 读取当前版本并确认 tag 未被占用
const configPath = "mygo.config.ts";
const config = readFileSync(configPath, "utf8");
const versionMatch = /version:\s*"([^"]+)"/.exec(config);
if (!versionMatch) {
  fail(`无法从 ${configPath} 读取 version`);
}
const currentVersion = versionMatch[1];
const tag = `v${version}`;

const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
if (branch === "HEAD") {
  fail("当前处于 detached HEAD,请切回分支后再发布");
}
if (git(["tag", "--list", tag]).trim()) {
  fail(`本地已存在 tag ${tag}`);
}
const remoteTag = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`]).trim();
if (remoteTag) {
  fail(`远端已存在 tag ${tag},不能重复发布`);
}

const needsBump = currentVersion !== version;
console.log(`当前版本: ${currentVersion} → 发布版本: ${version}`);
console.log(
  needsBump
    ? `将修改 ${configPath} 并提交 chore(release): ${tag}`
    : `${configPath} 版本已是 ${version},将直接对当前 HEAD 打 tag`,
);
console.log(`将创建 annotated tag ${tag} 并推送到 origin/${branch}`);

if (dryRun) {
  console.log("\n(dry-run) 校验通过,未做任何修改");
  process.exit(0);
}

// 4. 同步版本并提交
if (needsBump) {
  const updated = config.replace(/version:\s*"[^"]+"/, `version: "${version}"`);
  writeFileSync(configPath, updated);
  git(["add", configPath]);
  git(["commit", "-m", `chore(release): ${tag}`]);
  console.log(`✓ 已提交版本号更新`);
}

// 5. 打 tag
git(["tag", "-a", tag, "-m", `Knot ${tag}`]);
console.log(`✓ 已创建 tag ${tag}`);

// 6. 推送分支与 tag
if (noPush) {
  console.log(`· 已跳过推送(--no-push);手动执行: git push origin ${branch} && git push origin ${tag}`);
} else {
  git(["push", "origin", branch], { inherit: true });
  git(["push", "origin", tag], { inherit: true });
  console.log(`✓ 已推送 ${branch} 与 ${tag}`);
}

console.log(`\nGitHub Actions 将自动构建、发布并校验线上更新源:`);
console.log(`  ${REPO_URL}/actions/workflows/build.yml`);
