package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata"

	"xunlei-web/internal/auth"
	"xunlei-web/internal/server"
	"xunlei-web/internal/store"
	"xunlei-web/internal/xunlei"
	"xunlei-web/web"
)

func main() {
	port := envOr("PORT", "2345")
	dataDir := envOr("DATA_DIR", "/app/data")
	sockPath := envOr("XUNLEI_SOCK", "/var/packages/pan-xunlei-com/target/var/pan-xunlei-com.sock")
	appPassword := os.Getenv("APP_PASSWORD")

	st, err := store.Open(dataDir)
	if err != nil {
		log.Fatalf("初始化数据目录失败 (%s): %v", dataDir, err)
	}

	if appPassword == "" {
		_, hash, _, _ := st.GetAuthState()
		if hash == "" {
			log.Println("[WARN] 未设置 APP_PASSWORD 环境变量，已使用默认密码 \"admin\"，请登录后尽快在设置中修改！")
		}
	}

	authMgr, err := auth.NewManager(st, appPassword)
	if err != nil {
		log.Fatalf("初始化鉴权模块失败: %v", err)
	}

	xlClient := xunlei.NewClient(sockPath)
	sockStatus := xlClient.CheckSocket()
	if sockStatus.Available {
		log.Printf("[OK] 已检测到群晖迅雷 Socket: %s", sockStatus.Endpoint)
	} else {
		log.Printf("[WARN] %s (%s)", sockStatus.Message, sockStatus.Endpoint)
	}

	srv := server.New(authMgr, st, xlClient, web.StaticFS())
	httpServer := &http.Server{
		Addr:              ":" + port,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("迅雷独立 Web 管理端已启动: http://0.0.0.0:%s", port)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("HTTP 服务异常退出: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	log.Println("正在优雅关闭服务...")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
