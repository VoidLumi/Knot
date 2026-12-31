package service

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/besscroft/knot/internal/engine"
)

// reserveLoopbackPorts 占住从 base 开始的 n 个连续回环端口，并确保
// base+n 当前空闲（留给被测的自动顺延逻辑）。
func reserveLoopbackPorts(t *testing.T, n int) (int, []net.Listener) {
	t.Helper()
	for attempt := 0; attempt < 100; attempt++ {
		first, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		base := first.Addr().(*net.TCPAddr).Port
		if base+n+1 > 65535 {
			_ = first.Close()
			continue
		}
		lns := []net.Listener{first}
		ok := true
		for i := 1; i <= n; i++ {
			ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", base+i))
			if err != nil {
				ok = false
				break
			}
			lns = append(lns, ln)
		}
		if ok {
			// 最后一个监听器只用于确认目标端口空闲，随后释放。
			_ = lns[len(lns)-1].Close()
			return base, lns[:len(lns)-1]
		}
		for _, ln := range lns {
			_ = ln.Close()
		}
	}
	t.Fatal("无法找到连续空闲端口")
	return 0, nil
}

func setupMediaServerTest(t *testing.T, webPort int, webAccess bool) {
	t.Helper()
	dir := t.TempDir()
	oldSettings, oldMgr := settings, mgr
	st, err := loadSettings(filepath.Join(dir, "settings.json"), Settings{
		DownloadDir: dir,
		WebPort:     webPort,
		WebAccess:   webAccess,
		SniffTypes:  AllSniffTypes,
	})
	if err != nil {
		t.Fatal(err)
	}
	settings = st
	m := engine.NewManager(engine.NewStore(filepath.Join(dir, "tasks.json")), 1)
	m.Start()
	mgr = m
	t.Cleanup(func() {
		StopMediaServer()
		settings, mgr = oldSettings, oldMgr
		m.Shutdown()
	})
}

// 配置端口被占用时，媒体服务应逐号顺延，而不是落到随机端口或继续
// 绑定一个回环被其他进程遮蔽的端口。access=true 覆盖 Windows 上
// 0.0.0.0 与已有 127.0.0.1 监听共存的场景。
func TestMediaServerScansToNextPort(t *testing.T) {
	for _, access := range []bool{false, true} {
		name := "loopback"
		if access {
			name = "lan"
		}
		t.Run(name, func(t *testing.T) {
			base, held := reserveLoopbackPorts(t, 2)
			defer func() {
				for _, ln := range held {
					_ = ln.Close()
				}
			}()
			setupMediaServerTest(t, base, access)

			StartMediaServer()
			want := "http://127.0.0.1:" + strconv.Itoa(base+2)
			if got := MediaBase(); got != want {
				t.Fatalf("配置端口 %d 被占用时应顺延到 %d，got %q", base, base+2, got)
			}

			resp, err := http.Get(want + "/api/ping")
			if err != nil {
				t.Fatalf("访问顺延后的媒体服务失败: %v", err)
			}
			defer resp.Body.Close()
			var out struct {
				OK      bool   `json:"ok"`
				Service string `json:"service"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
				t.Fatalf("ping 响应解析失败: %v", err)
			}
			if !out.OK || out.Service != "knot" {
				t.Fatalf("ping 应表明 Knot 身份，got %+v", out)
			}
		})
	}
}
