// Command verify-update 验证线上更新源是否可用:
//   - 轮询官网 Worker 的 /update/update-<target>.json,直到版本等于目标版本;
//   - 检查 manifest 的版本、更新说明、URL 域名与签名;
//   - 下载各平台更新包与 delta,校验大小和 Ed25519 签名。
//
// 用法:
//
//	go run ./scripts/verify-update -version 0.2.2 -key <updates.publicKey>
//
// CI 在 Release 发布后运行它,确认应用内更新真的能拿到并信任新版本。
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

const (
	defaultFeed = "https://knot.zzzvoid.com/update"
	maxManifest = 1 << 20
	userAgent   = "knot-verify-update"
)

type artifact struct {
	From      string `json:"from,omitempty"`
	Version   string `json:"version,omitempty"`
	URL       string `json:"url"`
	Size      int64  `json:"size"`
	Signature string `json:"signature"`
}

type manifest struct {
	Version   string     `json:"version"`
	Notes     string     `json:"notes"`
	Date      string     `json:"date"`
	URL       string     `json:"url"`
	Size      int64      `json:"size"`
	Signature string     `json:"signature"`
	Deltas    []artifact `json:"deltas"`
	Previous  []artifact `json:"previous"`
}

func main() {
	feed := flag.String("feed", defaultFeed, "更新源目录(与 mygo.config.ts 的 updates.url 一致)")
	version := flag.String("version", "", "期望的版本号,例如 0.2.2")
	key := flag.String("key", "", "更新公钥(updates.publicKey 的 base64 Ed25519 公钥)")
	targets := flag.String("targets", "windows-amd64,windows-arm64,darwin-universal", "逗号分隔的更新平台")
	wait := flag.Duration("wait", 15*time.Minute, "等待新 manifest 生效的最长时间")
	interval := flag.Duration("interval", 10*time.Second, "轮询间隔")
	archives := flag.Bool("archives", true, "下载更新包并校验大小与签名")
	deltas := flag.Bool("deltas", true, "下载 delta 并校验大小与签名")
	flag.Parse()

	if *version == "" {
		fail("缺少 -version")
	}
	if *key == "" {
		fail("缺少 -key")
	}
	pub, err := parsePublicKey(*key)
	if err != nil {
		fail("%v", err)
	}
	base := strings.TrimRight(*feed, "/")
	client := &http.Client{Timeout: 5 * time.Minute}

	ctx, cancel := context.WithTimeout(context.Background(), *wait)
	defer cancel()

	targetList := strings.Split(*targets, ",")
	for i := range targetList {
		targetList[i] = strings.TrimSpace(targetList[i])
	}

	for _, target := range targetList {
		fmt.Printf("== %s ==\n", target)
		m, err := waitManifest(ctx, client, base, target, *version, *interval)
		if err != nil {
			fail("%s: %v", target, err)
		}
		fmt.Printf("✓ manifest v%s (%s, %d 条更新说明)\n", m.Version, m.Date, len(m.Notes))

		if err := verifyManifest(m, base, *version); err != nil {
			fail("%s: %v", target, err)
		}

		if *archives {
			if err := verifyArtifact(ctx, client, pub, "更新包", m.URL, m.Size, m.Signature); err != nil {
				fail("%s: %v", target, err)
			}
		}
		if *deltas {
			for _, d := range m.Deltas {
				if d.From == "" {
					fail("%s: delta 缺少 from 版本", target)
				}
				label := fmt.Sprintf("delta %s→%s", d.From, m.Version)
				if err := verifyArtifact(ctx, client, pub, label, d.URL, d.Size, d.Signature); err != nil {
					fail("%s: %v", target, err)
				}
			}
			if len(m.Deltas) == 0 {
				fmt.Println("· 暂无 delta(首个带 manifest 的版本或没有更小的增量包属正常)")
			}
		}
		for _, p := range m.Previous {
			if p.Version == "" || !strings.HasPrefix(p.URL, base+"/") || p.Signature == "" {
				fail("%s: manifest.previous 条目无效: %+v", target, p)
			}
		}
	}
	fmt.Printf("\n线上更新源校验通过: v%s (%s)\n", *version, base)
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "✗ "+format+"\n", args...)
	os.Exit(1)
}

func parsePublicKey(s string) (ed25519.PublicKey, error) {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s))
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, errors.New("更新公钥格式无效")
	}
	return ed25519.PublicKey(b), nil
}

func fetchManifest(ctx context.Context, client *http.Client, url string) (*manifest, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxManifest+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxManifest {
		return nil, errors.New("manifest 超过 1 MiB")
	}
	var m manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, fmt.Errorf("解析 manifest: %w", err)
	}
	return &m, nil
}

// waitManifest 轮询 manifest,直到它声明的版本等于 want 或超时。
// 新 Release 发布后 Worker 缓存可能需要一点时间才刷新。
func waitManifest(ctx context.Context, client *http.Client, base, target, want string, interval time.Duration) (*manifest, error) {
	url := base + "/update-" + target + ".json"
	var last string
	for {
		m, err := fetchManifest(ctx, client, url)
		switch {
		case err == nil && m.Version == want:
			return m, nil
		case err == nil:
			last = fmt.Sprintf("线上版本是 %s,等待 %s", m.Version, want)
		default:
			last = err.Error()
		}
		if ctx.Err() != nil {
			return nil, fmt.Errorf("等待 v%s 超时: %s", want, last)
		}
		fmt.Printf("… %s, %s 后重试\n", last, interval)
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("等待 v%s 超时: %s", want, last)
		case <-time.After(interval):
		}
	}
}

func verifyManifest(m *manifest, base, want string) error {
	if m.Version != want {
		return fmt.Errorf("manifest version=%q,期望 %q", m.Version, want)
	}
	if strings.TrimSpace(m.Notes) == "" {
		return errors.New("manifest 缺少更新说明(notes)")
	}
	if m.Size <= 0 || m.Size > 1<<30 {
		return fmt.Errorf("manifest 更新包大小无效: %d", m.Size)
	}
	if m.Signature == "" {
		return errors.New("manifest 缺少更新包签名")
	}
	if !strings.HasPrefix(m.URL, base+"/") {
		return fmt.Errorf("更新包 URL 未指向官网更新源: %q", m.URL)
	}
	for _, d := range m.Deltas {
		if !strings.HasPrefix(d.URL, base+"/") {
			return fmt.Errorf("delta URL 未指向官网更新源: %q", d.URL)
		}
		if d.Size <= 0 || d.Size > 1<<30 {
			return fmt.Errorf("delta 大小无效: %d", d.Size)
		}
		if d.Signature == "" {
			return errors.New("delta 缺少签名")
		}
	}
	return nil
}

// verifyArtifact 下载 URL,校验字节数、SHA-256 摘要与 Ed25519 签名。
func verifyArtifact(ctx context.Context, client *http.Client, pub ed25519.PublicKey, label, url string, size int64, signature string) error {
	sig, err := base64.StdEncoding.DecodeString(signature)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return fmt.Errorf("%s 签名格式无效", label)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("下载 %s: %w", label, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("下载 %s: %s (%s)", label, resp.Status, url)
	}
	sum := sha256.New()
	n, err := io.Copy(sum, resp.Body)
	if err != nil {
		return fmt.Errorf("读取 %s: %w", label, err)
	}
	if n != size {
		return fmt.Errorf("%s 大小 %d,manifest 声明 %d", label, n, size)
	}
	if !ed25519.Verify(pub, sum.Sum(nil), sig) {
		return fmt.Errorf("%s 签名校验失败(与 updates.publicKey 不匹配)", label)
	}
	fmt.Printf("✓ %s %.2f MB 大小与签名校验通过\n", label, float64(n)/(1<<20))
	return nil
}
