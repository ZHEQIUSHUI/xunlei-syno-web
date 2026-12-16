package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"xunlei-web/internal/auth"
	"xunlei-web/internal/store"
	"xunlei-web/internal/xunlei"
)

type Server struct {
	auth        *auth.Manager
	store       *store.Store
	xunlei      *xunlei.Client
	staticFS    fs.FS
	nativeProxy http.Handler
	mux         *http.ServeMux
}

func New(authMgr *auth.Manager, st *store.Store, xl *xunlei.Client, staticFS fs.FS) *Server {
	s := &Server{
		auth:        authMgr,
		store:       st,
		xunlei:      xl,
		staticFS:    staticFS,
		nativeProxy: xl.NewNativeProxy("/native"),
		mux:         http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	// Auth endpoints (public)
	s.mux.HandleFunc("GET /api/auth/status", s.handleAuthStatus)
	s.mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	s.mux.HandleFunc("POST /api/auth/logout", s.handleLogout)

	// Protected API endpoints
	s.mux.Handle("POST /api/auth/password", s.requireAuth(http.HandlerFunc(s.handleChangePassword)))
	s.mux.Handle("GET /api/status", s.requireAuth(http.HandlerFunc(s.handleStatus)))
	s.mux.Handle("GET /api/tasks", s.requireAuth(http.HandlerFunc(s.handleListTasks)))
	s.mux.Handle("GET /api/tasks/files", s.requireAuth(http.HandlerFunc(s.handleTaskFiles)))
	s.mux.Handle("POST /api/tasks/parse", s.requireAuth(http.HandlerFunc(s.handleParseURLs)))
	s.mux.Handle("POST /api/tasks/parse-torrent", s.requireAuth(http.HandlerFunc(s.handleParseTorrents)))
	s.mux.Handle("POST /api/tasks/batch-create", s.requireAuth(http.HandlerFunc(s.handleBatchCreate)))
	s.mux.Handle("POST /api/tasks/batch-action", s.requireAuth(http.HandlerFunc(s.handleBatchAction)))
	s.mux.Handle("POST /api/hidden/prune", s.requireAuth(http.HandlerFunc(s.handlePruneHidden)))
	s.mux.Handle("GET /api/paths", s.requireAuth(http.HandlerFunc(s.handleListPaths)))
	s.mux.Handle("POST /api/preferences", s.requireAuth(http.HandlerFunc(s.handleSavePreferences)))

	// Native Xunlei reverse proxy (protected)
	s.mux.HandleFunc("/native", s.handleNativeRedirect)
	s.mux.HandleFunc("/native/", s.handleNativeProxy)

	// Frontend static files
	fileServer := http.FileServer(http.FS(s.staticFS))
	s.mux.Handle("/", fileServer)
}

func (s *Server) requireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.auth.IsAuthenticated(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "请先登录"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleNativeRedirect(w http.ResponseWriter, r *http.Request) {
	if !s.auth.IsAuthenticated(r) {
		http.Redirect(w, r, "/?next=/native/", http.StatusFound)
		return
	}
	http.Redirect(w, r, "/native/", http.StatusFound)
}

func (s *Server) handleNativeProxy(w http.ResponseWriter, r *http.Request) {
	if !s.auth.IsAuthenticated(r) {
		if strings.Contains(r.Header.Get("Accept"), "text/html") {
			http.Redirect(w, r, "/?next=/native/", http.StatusFound)
			return
		}
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "请先登录"})
		return
	}
	s.nativeProxy.ServeHTTP(w, r)
}

func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": s.auth.IsAuthenticated(r),
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password string `json:"password"`
		Remember bool   `json:"remember"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式错误"})
		return
	}
	if err := s.auth.VerifyPassword(auth.ClientIP(r), req.Password); err != nil {
		code := http.StatusUnauthorized
		if errors.Is(err, auth.ErrRateLimited) {
			code = http.StatusTooManyRequests
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	if err := s.auth.IssueCookie(w, r, req.Remember); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "签发登录状态失败"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	s.auth.ClearCookie(w)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	var req struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式错误"})
		return
	}
	if err := s.auth.ChangePassword(req.CurrentPassword, req.NewPassword); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	// Re-issue cookie with new signing secret so current session remains logged in
	_ = s.auth.IssueCookie(w, r, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()

	sock := s.xunlei.CheckSocket()
	var dev xunlei.DeviceInfo
	var about xunlei.AboutInfo
	var devErr string

	if sock.Available {
		d, err := s.xunlei.GetDeviceInfo(ctx, false)
		dev = d
		if err != nil {
			devErr = err.Error()
		} else {
			if ab, err := s.xunlei.GetAbout(ctx); err == nil {
				about = ab
			}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"socket":       sock,
		"device":       dev,
		"device_error": devErr,
		"about":        about,
		"preferences":  s.store.GetPreferences(),
		"hidden_count": len(s.store.HiddenMap()),
	})
}

type TaskSummary struct {
	Total      int   `json:"total"`
	Running    int   `json:"running"`
	Pending    int   `json:"pending"`
	Paused     int   `json:"paused"`
	Complete   int   `json:"complete"`
	Error      int   `json:"error"`
	TotalSpeed int64 `json:"total_speed"`
}

type HiddenTaskView struct {
	xunlei.Task
	HiddenAt string `json:"hidden_at,omitempty"`
	Stale    bool   `json:"stale,omitempty"`
}

func (s *Server) handleListTasks(w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	if scope == "" {
		scope = "main"
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	tasks, dev, err := s.xunlei.ListTasks(ctx)
	if err != nil {
		code := http.StatusBadGateway
		notLoggedIn := errors.Is(err, xunlei.ErrNotLoggedIn)
		if notLoggedIn {
			code = http.StatusOK
		}
		writeJSON(w, code, map[string]any{
			"error":            err.Error(),
			"xunlei_logged_in": !notLoggedIn && dev.LoggedIn,
			"tasks":            []any{},
			"summary":          TaskSummary{},
		})
		return
	}

	hiddenMap := s.store.HiddenMap()

	if scope == "hidden" {
		liveByID := make(map[string]xunlei.Task, len(tasks))
		for _, t := range tasks {
			liveByID[t.ID] = t
		}
		out := make([]HiddenTaskView, 0, len(hiddenMap))
		var summary TaskSummary
		staleCount := 0

		// Live hidden tasks first (preserving Xunlei order)
		seen := make(map[string]bool, len(hiddenMap))
		for _, t := range tasks {
			h, ok := hiddenMap[t.ID]
			if !ok {
				continue
			}
			seen[t.ID] = true
			t.Hidden = true
			addToSummary(&summary, t)
			out = append(out, HiddenTaskView{
				Task:     t,
				HiddenAt: h.HiddenAt.Format(time.RFC3339),
			})
		}
		// Stale hidden records (removed externally from Xunlei)
		for id, h := range hiddenMap {
			if seen[id] {
				continue
			}
			staleCount++
			out = append(out, HiddenTaskView{
				Task: xunlei.Task{
					ID:       h.ID,
					Name:     h.Name,
					FileSize: h.FileSize,
					URL:      h.URL,
					Phase:    "error",
					Message:  "底层迅雷中已不存在该任务（可清理）",
					Hidden:   true,
				},
				HiddenAt: h.HiddenAt.Format(time.RFC3339),
				Stale:    true,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"xunlei_logged_in": true,
			"device":           dev,
			"tasks":            out,
			"summary":          summary,
			"stale_count":      staleCount,
		})
		return
	}

	// Main scope: strictly exclude hidden tasks from both list and summary counts
	visible := make([]xunlei.Task, 0, len(tasks))
	var summary TaskSummary
	for _, t := range tasks {
		if _, isHidden := hiddenMap[t.ID]; isHidden {
			continue
		}
		addToSummary(&summary, t)
		visible = append(visible, t)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"xunlei_logged_in": true,
		"device":           dev,
		"tasks":            visible,
		"summary":          summary,
	})
}

func addToSummary(s *TaskSummary, t xunlei.Task) {
	s.Total++
	switch t.Phase {
	case "running":
		s.Running++
		s.TotalSpeed += t.Speed
	case "pending":
		s.Pending++
	case "paused":
		s.Paused++
	case "complete":
		s.Complete++
	case "error":
		s.Error++
	}
}

func (s *Server) handleTaskFiles(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	parentID := strings.TrimSpace(r.URL.Query().Get("parent_id"))
	space := strings.TrimSpace(r.URL.Query().Get("space"))
	taskID := strings.TrimSpace(r.URL.Query().Get("task_id"))

	if parentID != "" {
		files, err := s.xunlei.ListTaskFiles(ctx, parentID, space)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"files": files, "source": "live"})
		return
	}

	if taskID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 task_id 或 parent_id"})
		return
	}

	tasks, _, err := s.xunlei.ListTasks(ctx)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	var target *xunlei.Task
	for i := range tasks {
		if tasks[i].ID == taskID {
			target = &tasks[i]
			break
		}
	}
	if target == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到该任务"})
		return
	}

	// 1. Live sub-files from Xunlei (includes per-file progress even while downloading)
	if target.FileID != "" {
		files, err := s.xunlei.ListTaskFiles(ctx, target.FileID, target.Space)
		if err == nil && len(files) > 0 {
			writeJSON(w, http.StatusOK, map[string]any{
				"task":   target,
				"files":  files,
				"source": "live",
			})
			return
		}
	}

	// 2. Fallback: if multi-file task has no live file_id yet (e.g. pending/error), preview from URL metadata
	if target.URL != "" && target.TotalFileCount > 1 {
		parsed := s.xunlei.ParseURL(ctx, target.URL)
		if parsed.Error == "" && len(parsed.SubFiles) > 0 {
			files := make([]xunlei.TaskFile, 0, len(parsed.SubFiles))
			for _, sf := range parsed.SubFiles {
				files = append(files, xunlei.TaskFile{
					ID:       "",
					Name:     sf.Path,
					Kind:     "drive#file",
					Size:     sf.FileSize,
					Progress: target.Progress,
					Phase:    target.Phase,
					MimeType: sf.MimeType,
				})
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"task":   target,
				"files":  files,
				"source": "preview",
			})
			return
		}
	}

	// 3. Single-file task fallback
	single := []xunlei.TaskFile{{
		ID:           target.FileID,
		Name:         target.Name,
		Kind:         "drive#file",
		Size:         target.FileSize,
		DownloadSize: target.DownloadSize,
		Progress:     target.Progress,
		Phase:        target.Phase,
		RealPath:     target.RealPath,
	}}
	writeJSON(w, http.StatusOK, map[string]any{
		"task":   target,
		"files":  single,
		"source": "single",
	})
}

func (s *Server) handleParseURLs(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URLs []string `json:"urls"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式错误"})
		return
	}
	unique := dedupeURLs(req.URLs)
	if len(unique) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请至少输入一条有效链接"})
		return
	}
	if len(unique) > 100 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "单次最多解析 100 条链接"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	results := make([]xunlei.ParsedResource, 0, len(unique))
	for _, u := range unique {
		results = append(results, s.xunlei.ParseURL(ctx, u))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": results})
}

func (s *Server) handleParseTorrents(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "解析上传文件失败: " + err.Error()})
		return
	}
	files := r.MultipartForm.File["files"]
	if len(files) == 0 {
		files = r.MultipartForm.File["file"]
	}
	if len(files) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请上传至少一个 .torrent 种子文件"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	results := make([]xunlei.ParsedResource, 0, len(files))
	for _, fh := range files {
		if !strings.HasSuffix(strings.ToLower(fh.Filename), ".torrent") {
			results = append(results, xunlei.ParsedResource{
				Name:  fh.Filename,
				Error: "仅支持 .torrent 种子文件",
			})
			continue
		}
		f, err := fh.Open()
		if err != nil {
			results = append(results, xunlei.ParsedResource{Name: fh.Filename, Error: err.Error()})
			continue
		}
		raw, err := io.ReadAll(io.LimitReader(f, 10<<20))
		_ = f.Close()
		if err != nil {
			results = append(results, xunlei.ParsedResource{Name: fh.Filename, Error: err.Error()})
			continue
		}
		parsed, err := s.xunlei.UploadTorrent(ctx, fh.Filename, raw)
		if err != nil {
			results = append(results, xunlei.ParsedResource{Name: fh.Filename, Error: err.Error()})
			continue
		}
		results = append(results, parsed)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": results})
}

type batchCreateItemResult struct {
	URL    string `json:"url"`
	Name   string `json:"name"`
	TaskID string `json:"task_id,omitempty"`
	OK     bool   `json:"ok"`
	Error  string `json:"error,omitempty"`
}

func (s *Server) handleBatchCreate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Items            []xunlei.CreateTaskInput `json:"items"`
		URLs             []string                 `json:"urls"`
		ParentFolderID   string                   `json:"parent_folder_id"`
		ParentFolderPath string                   `json:"parent_folder_path"`
		HideAfterCreate  bool                     `json:"hide_after_create"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式错误"})
		return
	}

	items := req.Items
	if len(items) == 0 && len(req.URLs) > 0 {
		for _, u := range dedupeURLs(req.URLs) {
			items = append(items, xunlei.CreateTaskInput{URL: u})
		}
	}
	if len(items) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "没有待创建的任务"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()

	// Remember folder selection
	if req.ParentFolderID != "" || req.ParentFolderPath != "" {
		pref := s.store.GetPreferences()
		pref.DefaultFolderID = req.ParentFolderID
		pref.DefaultFolderPath = req.ParentFolderPath
		_ = s.store.SetPreferences(pref)
	}

	results := make([]batchCreateItemResult, 0, len(items))
	var toHide []store.HiddenTask
	succeeded, failed := 0, 0

	for _, it := range items {
		it.URL = strings.TrimSpace(it.URL)
		if it.URL == "" {
			continue
		}
		if it.ParentFolderID == "" {
			it.ParentFolderID = req.ParentFolderID
		}
		if it.ParentFolderPath == "" {
			it.ParentFolderPath = req.ParentFolderPath
		}
		// If caller passed raw URL without pre-parsing, parse it first to fill metadata
		if it.Name == "" {
			parsed := s.xunlei.ParseURL(ctx, it.URL)
			if parsed.Error != "" {
				failed++
				results = append(results, batchCreateItemResult{URL: it.URL, OK: false, Error: parsed.Error})
				continue
			}
			it.URL = parsed.URL
			it.Name = parsed.Name
			it.FileName = parsed.FileName
			it.FileSize = parsed.FileSize
			it.FileCount = parsed.FileCount
			it.MimeType = parsed.MimeType
		}

		created, err := s.xunlei.CreateURLTask(ctx, it)
		if err != nil {
			failed++
			results = append(results, batchCreateItemResult{
				URL:   it.URL,
				Name:  it.Name,
				OK:    false,
				Error: err.Error(),
			})
			continue
		}
		succeeded++
		results = append(results, batchCreateItemResult{
			URL:    it.URL,
			Name:   created.Name,
			TaskID: created.ID,
			OK:     true,
		})
		if req.HideAfterCreate && created.ID != "" {
			toHide = append(toHide, store.HiddenTask{
				ID:       created.ID,
				Name:     created.Name,
				FileSize: created.FileSize,
				URL:      it.URL,
			})
		}
	}

	if len(toHide) > 0 {
		_ = s.store.HideTasks(toHide)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"succeeded": succeeded,
		"failed":    failed,
		"results":   results,
	})
}

func (s *Server) handleBatchAction(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Action      string   `json:"action"` // pause, resume, retry, delete, hide, unhide
		IDs         []string `json:"ids"`
		DeleteFiles bool     `json:"delete_files"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式错误"})
		return
	}
	if len(req.IDs) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未选择任何任务"})
		return
	}

	// Unhide does not even need Xunlei socket online
	if req.Action == "unhide" {
		if err := s.store.UnhideTasks(req.IDs); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"succeeded": len(req.IDs), "failed": 0})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	tasks, _, err := s.xunlei.ListTasks(ctx)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	byID := make(map[string]xunlei.Task, len(tasks))
	for _, t := range tasks {
		byID[t.ID] = t
	}

	if req.Action == "hide" {
		toHide := make([]store.HiddenTask, 0, len(req.IDs))
		for _, id := range req.IDs {
			if t, ok := byID[id]; ok {
				toHide = append(toHide, store.HiddenTask{
					ID:       t.ID,
					Name:     t.Name,
					FileSize: t.FileSize,
					URL:      t.URL,
				})
			} else {
				toHide = append(toHide, store.HiddenTask{ID: id})
			}
		}
		if err := s.store.HideTasks(toHide); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"succeeded": len(toHide), "failed": 0})
		return
	}

	if req.Action == "delete" && !req.DeleteFiles {
		var liveIDs []string
		for _, id := range req.IDs {
			if _, ok := byID[id]; ok {
				liveIDs = append(liveIDs, id)
			}
		}
		if len(liveIDs) > 0 {
			if err := s.xunlei.DeleteTasks(ctx, liveIDs); err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
				return
			}
		}
		_ = s.store.UnhideTasks(req.IDs)
		writeJSON(w, http.StatusOK, map[string]any{"succeeded": len(req.IDs), "failed": 0})
		return
	}

	succeeded, failed := 0, 0
	var errs []string
	hiddenMap := s.store.HiddenMap()

	for _, id := range req.IDs {
		t, ok := byID[id]
		if !ok {
			if req.Action == "delete" {
				_ = s.store.UnhideTasks([]string{id})
				succeeded++
				continue
			}
			failed++
			errs = append(errs, id+": 任务不存在")
			continue
		}

		switch req.Action {
		case "pause":
			if err := s.xunlei.OperateTask(ctx, t.ID, t.Space, t.Type, "pause"); err != nil {
				failed++
				errs = append(errs, t.Name+": "+err.Error())
			} else {
				succeeded++
			}
		case "resume":
			if err := s.xunlei.OperateTask(ctx, t.ID, t.Space, t.Type, "running"); err != nil {
				failed++
				errs = append(errs, t.Name+": "+err.Error())
			} else {
				succeeded++
			}
		case "delete":
			// delete_files == true
			if err := s.xunlei.OperateTask(ctx, t.ID, t.Space, t.Type, "delete"); err != nil {
				failed++
				errs = append(errs, t.Name+": "+err.Error())
			} else {
				_ = s.store.UnhideTasks([]string{t.ID})
				succeeded++
			}
		case "retry":
			if t.URL != "" {
				if err := s.xunlei.DeleteTasks(ctx, []string{t.ID}); err != nil {
					failed++
					errs = append(errs, t.Name+": "+err.Error())
					continue
				}
				recreated, err := s.xunlei.CreateURLTask(ctx, xunlei.CreateTaskInput{
					URL:              t.URL,
					Name:             t.Name,
					FileName:         t.FileName,
					FileSize:         t.FileSize,
					FileCount:        t.TotalFileCount,
					SubFileIndex:     t.SubFileIndex,
					ParentFolderID:   t.ParentFolderID,
					ParentFolderPath: t.ParentFolderPath,
				})
				if err != nil {
					failed++
					errs = append(errs, t.Name+": "+err.Error())
					continue
				}
				if _, wasHidden := hiddenMap[t.ID]; wasHidden {
					_ = s.store.UnhideTasks([]string{t.ID})
					if recreated.ID != "" {
						_ = s.store.HideTasks([]store.HiddenTask{{
							ID:       recreated.ID,
							Name:     recreated.Name,
							FileSize: recreated.FileSize,
							URL:      t.URL,
						}})
					}
				}
				succeeded++
			} else {
				if err := s.xunlei.OperateTask(ctx, t.ID, t.Space, t.Type, "running"); err != nil {
					failed++
					errs = append(errs, t.Name+": "+err.Error())
				} else {
					succeeded++
				}
			}
		default:
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "不支持的操作: " + req.Action})
			return
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"succeeded": succeeded,
		"failed":    failed,
		"errors":    errs,
	})
}

func (s *Server) handlePruneHidden(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	tasks, _, err := s.xunlei.ListTasks(ctx)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	live := make(map[string]struct{}, len(tasks))
	for _, t := range tasks {
		live[t.ID] = struct{}{}
	}
	removed, err := s.store.PruneHidden(live)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": removed})
}

func (s *Server) handleListPaths(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	parentID := r.URL.Query().Get("parent_id")
	var (
		paths []xunlei.DownloadFolder
		err   error
	)
	if parentID == "" {
		paths, err = s.xunlei.ListDownloadPaths(ctx)
	} else {
		paths, err = s.xunlei.ListFolders(ctx, parentID)
	}
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"paths":       paths,
		"preferences": s.store.GetPreferences(),
	})
}

func (s *Server) handleSavePreferences(w http.ResponseWriter, r *http.Request) {
	var req store.Preferences
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式错误"})
		return
	}
	if err := s.store.SetPreferences(req); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "preferences": s.store.GetPreferences()})
}

func dedupeURLs(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		for _, line := range strings.Split(raw, "\n") {
			u := strings.TrimSpace(line)
			if u == "" || seen[u] {
				continue
			}
			seen[u] = true
			out = append(out, u)
		}
	}
	return out
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 4<<20))
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
