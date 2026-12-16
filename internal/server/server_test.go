package server_test

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"xunlei-web/internal/auth"
	"xunlei-web/internal/server"
	"xunlei-web/internal/store"
	"xunlei-web/internal/xunlei"
	"xunlei-web/web"
)

type mockXunlei struct {
	mu          sync.Mutex
	token       string
	tasks       map[string]map[string]any
	nextID      int
	deletedFile map[string]bool
}

func startMockXunleiSocket(t *testing.T) (string, *mockXunlei, func()) {
	t.Helper()
	dir := t.TempDir()
	sock := filepath.Join(dir, "pan-xunlei-com.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}

	m := &mockXunlei{
		token:  "mock-pan-auth-token-123",
		nextID: 100,
		tasks: map[string]map[string]any{
			"t1": {
				"id":           "t1",
				"name":         "ubuntu.iso",
				"file_name":    "ubuntu.iso",
				"file_id":      "file_t1",
				"type":         "user#download-url",
				"phase":        "PHASE_TYPE_RUNNING",
				"space":        "dev-space-1",
				"progress":     50,
				"file_size":    "104857600",
				"created_time": "2026-12-15T10:00:00Z",
				"params": map[string]any{
					"speed":              "1048576",
					"download_size":      "52428800",
					"url":                "magnet:?xt=urn:btih:aaa",
					"parent_folder_id":   "dir1",
					"parent_folder_path": "/迅雷/下载",
				},
			},
			"t2": {
				"id":           "t2",
				"name":         "secret-movie.mkv",
				"file_name":    "secret-movie.mkv",
				"type":         "user#download-url",
				"phase":        "PHASE_TYPE_COMPLETE",
				"space":        "dev-space-1",
				"progress":     100,
				"file_size":    "209715200",
				"created_time": "2026-12-15T11:00:00Z",
				"params": map[string]any{
					"speed":              "0",
					"url":                "magnet:?xt=urn:btih:bbb",
					"parent_folder_id":   "dir1",
					"parent_folder_path": "/迅雷/下载",
				},
			},
		},
		deletedFile: make(map[string]bool),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html")
			_, _ = io.WriteString(w, `<!DOCTYPE html><html><script>function uiauth(value){ return "`+m.token+`" }</script><body>Native Xunlei OK</body></html>`)
			return
		}
		http.NotFound(w, r)
	})

	checkAuth := func(w http.ResponseWriter, r *http.Request) bool {
		if r.Header.Get("pan-auth") != m.token {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":"invalid_pan_auth"}`)
			return false
		}
		return true
	}

	mux.HandleFunc("/device/info/watch", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		if r.Header.Get("Device-Space") != "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"unexpected_device_space"}`)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"target":       "dev-space-1",
			"product_name": "群晖",
			"user":         map[string]any{"id": "88888", "name": "junda"},
			"downloads":    []any{map[string]any{"path": "/迅雷/下载", "usage": "250000000", "limit": "1000000000"}},
		})
	})

	mux.HandleFunc("/drive/v1/tasks", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		if r.Header.Get("Device-Space") != "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"unexpected_device_space"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("type") == "user#runner" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tasks": []any{
					map[string]any{
						"id":     "runner-other-pc",
						"name":   "Other-PC",
						"type":   "user#runner",
						"params": map[string]any{"target": "wrong-pc-space"},
					},
				},
			})
			return
		}
		if r.URL.Query().Get("space") != "dev-space-1" {
			_ = json.NewEncoder(w).Encode(map[string]any{"tasks": []any{}})
			return
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		filters := r.URL.Query().Get("filters")
		list := make([]any, 0, len(m.tasks))
		for _, v := range m.tasks {
			phase, _ := v["phase"].(string)
			if filters == "" || strings.Contains(filters, phase) {
				list = append(list, v)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"tasks": list})
	})

	mux.HandleFunc("/drive/v1/about", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"quota": map[string]any{"limit": "1000000000", "usage": "250000000"},
		})
	})

	mux.HandleFunc("/device/download_paths", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		_ = json.NewEncoder(w).Encode([]any{
			map[string]any{"file_id": "dir1", "name": "下载", "path": "/迅雷/下载"},
		})
	})

	mux.HandleFunc("/drive/v1/files", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		if r.URL.Query().Get("parent_id") == "file_t1" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"files": []any{
					map[string]any{
						"id":     "sf1",
						"name":   "EP01.mkv",
						"kind":   "drive#file",
						"size":   "1000000",
						"phase":  "PHASE_TYPE_COMPLETE",
						"params": map[string]any{"progress": "100", "download_size": "1000000"},
					},
					map[string]any{
						"id":     "sf2",
						"name":   "EP02.mkv",
						"kind":   "drive#file",
						"size":   "2000000",
						"phase":  "PHASE_TYPE_RUNNING",
						"params": map[string]any{"progress": "42", "download_size": "840000"},
					},
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"files": []any{}})
	})

	mux.HandleFunc("/drive/v1/resource/list", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		var body struct {
			URLs string `json:"urls"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if strings.Contains(body.URLs, "multibt") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"list_id": "lst_multi",
				"list": map[string]any{
					"resources": []any{
						map[string]any{
							"name":       "Season1.Pack",
							"file_name":  "Season1.Pack",
							"file_size":  "3072",
							"file_count": "2",
							"url":        body.URLs,
							"dir": map[string]any{
								"resources": []any{
									map[string]any{"name": "S01E01.mkv", "file_size": "2048", "file_index": "0"},
									map[string]any{"name": "Subs", "dir": map[string]any{
										"resources": []any{
											map[string]any{"name": "S01E01.srt", "file_size": "1024", "file_index": "1"},
										},
									}},
								},
							},
						},
					},
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"list_id": "lst1",
			"list": map[string]any{
				"resources": []any{
					map[string]any{
						"name":       "parsed-" + strings.TrimPrefix(body.URLs, "magnet:?xt="),
						"file_name":  "parsed.bin",
						"file_size":  "4096",
						"file_count": "1",
						"url":        body.URLs,
					},
				},
			},
		})
	})

	mux.HandleFunc("/device/btinfo", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		_ = r.ParseMultipartForm(4 << 20)
		if _, _, err := r.FormFile("file"); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"url": "magnet:?xt=urn:btih:fromtorrent",
		})
	})

	mux.HandleFunc("/drive/v1/task", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		var body struct {
			Name     string         `json:"name"`
			FileName string         `json:"file_name"`
			FileSize string         `json:"file_size"`
			Type     string         `json:"type"`
			Space    string         `json:"space"`
			Params   map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		m.mu.Lock()
		defer m.mu.Unlock()
		m.nextID++
		id := "t" + string(rune('0'+m.nextID%10)) + "_" + body.Name
		task := map[string]any{
			"id":        id,
			"name":      body.Name,
			"file_name": body.FileName,
			"type":      body.Type,
			"phase":     "PHASE_TYPE_PENDING",
			"space":     body.Space,
			"file_size": body.FileSize,
			"params":    body.Params,
		}
		m.tasks[id] = task
		_ = json.NewEncoder(w).Encode(map[string]any{"task": task})
	})

	mux.HandleFunc("/method/patch/drive/v1/task", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		var body struct {
			ID        string `json:"id"`
			SetParams struct {
				Spec string `json:"spec"`
			} `json:"set_params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		var spec struct {
			Phase string `json:"phase"`
		}
		_ = json.Unmarshal([]byte(body.SetParams.Spec), &spec)
		m.mu.Lock()
		defer m.mu.Unlock()
		if t, ok := m.tasks[body.ID]; ok {
			switch spec.Phase {
			case "pause":
				t["phase"] = "PHASE_TYPE_PAUSED"
			case "running":
				t["phase"] = "PHASE_TYPE_RUNNING"
			case "delete":
				delete(m.tasks, body.ID)
				m.deletedFile[body.ID] = true
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	mux.HandleFunc("/method/delete/drive/v1/tasks", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r) {
			return
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, id := range r.URL.Query()["task_ids"] {
			delete(m.tasks, id)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	return sock, m, func() {
		_ = srv.Close()
		_ = os.Remove(sock)
	}
}

func TestEndToEndFlow(t *testing.T) {
	sock, mock, cleanup := startMockXunleiSocket(t)
	defer cleanup()

	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	authMgr, err := auth.NewManager(st, "super-secret-123")
	if err != nil {
		t.Fatal(err)
	}
	xl := xunlei.NewClient(sock)
	srv := server.New(authMgr, st, xl, web.StaticFS())
	ts := httptest.NewServer(srv)
	defer ts.Close()

	// 1. Unauthenticated requests are blocked
	resp, err := http.Get(ts.URL + "/api/tasks")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /api/tasks, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Native proxy is also blocked when unauthenticated
	noRedirect := &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	resp, err = noRedirect.Get(ts.URL + "/native/")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusFound {
		t.Fatalf("expected 401/302 for unauthenticated /native/, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// 2. Wrong password rejected, correct password issues session cookie
	resp, err = http.Post(ts.URL+"/api/auth/login", "application/json", strings.NewReader(`{"password":"wrong"}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong password, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp, err = http.Post(ts.URL+"/api/auth/login", "application/json", strings.NewReader(`{"password":"super-secret-123","remember":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for login, got %d", resp.StatusCode)
	}
	cookies := resp.Cookies()
	resp.Body.Close()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie")
	}

	authedReq := func(method, path string, body io.Reader, ct string) *http.Response {
		req, err := http.NewRequest(method, ts.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range cookies {
			req.AddCookie(c)
		}
		if ct != "" {
			req.Header.Set("Content-Type", ct)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}

	// 3. List main tasks -> 2 tasks visible
	resp = authedReq("GET", "/api/tasks?scope=main", nil, "")
	var listRes struct {
		Tasks   []xunlei.Task      `json:"tasks"`
		Summary server.TaskSummary `json:"summary"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&listRes)
	resp.Body.Close()
	if len(listRes.Tasks) != 2 || listRes.Summary.Total != 2 {
		t.Fatalf("expected 2 main tasks, got %d", len(listRes.Tasks))
	}

	// 4. Hide t2 -> disappears from main list & summary, appears in hidden scope
	resp = authedReq("POST", "/api/tasks/batch-action", strings.NewReader(`{"action":"hide","ids":["t2"]}`), "application/json")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("hide failed: %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = authedReq("GET", "/api/tasks?scope=main", nil, "")
	listRes.Tasks = nil
	_ = json.NewDecoder(resp.Body).Decode(&listRes)
	resp.Body.Close()
	if len(listRes.Tasks) != 1 || listRes.Tasks[0].ID != "t1" || listRes.Summary.Total != 1 {
		t.Fatalf("expected only t1 in main scope, got %+v", listRes)
	}

	resp = authedReq("GET", "/api/tasks?scope=hidden", nil, "")
	var hiddenRes struct {
		Tasks []server.HiddenTaskView `json:"tasks"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&hiddenRes)
	resp.Body.Close()
	if len(hiddenRes.Tasks) != 1 || hiddenRes.Tasks[0].ID != "t2" {
		t.Fatalf("expected t2 in hidden scope, got %+v", hiddenRes.Tasks)
	}

	// 5. Unhide t2 -> returns to main list
	resp = authedReq("POST", "/api/tasks/batch-action", strings.NewReader(`{"action":"unhide","ids":["t2"]}`), "application/json")
	resp.Body.Close()
	resp = authedReq("GET", "/api/tasks?scope=main", nil, "")
	listRes.Tasks = nil
	_ = json.NewDecoder(resp.Body).Decode(&listRes)
	resp.Body.Close()
	if len(listRes.Tasks) != 2 {
		t.Fatalf("expected 2 tasks after unhide, got %d", len(listRes.Tasks))
	}

	// 6. Batch create with hide_after_create=true
	resp = authedReq("POST", "/api/tasks/batch-create", strings.NewReader(`{
		"urls": ["magnet:?xt=urn:btih:new1", "magnet:?xt=urn:btih:new2"],
		"parent_folder_id": "dir1",
		"parent_folder_path": "/迅雷/下载",
		"hide_after_create": true
	}`), "application/json")
	var createRes struct {
		Succeeded int `json:"succeeded"`
		Failed    int `json:"failed"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&createRes)
	resp.Body.Close()
	if createRes.Succeeded != 2 || createRes.Failed != 0 {
		t.Fatalf("expected 2 created, got %+v", createRes)
	}

	// Main list still has only 2 tasks, hidden has the 2 newly created tasks!
	resp = authedReq("GET", "/api/tasks?scope=hidden", nil, "")
	hiddenRes.Tasks = nil
	_ = json.NewDecoder(resp.Body).Decode(&hiddenRes)
	resp.Body.Close()
	if len(hiddenRes.Tasks) != 2 {
		t.Fatalf("expected 2 hidden tasks from batch create, got %d", len(hiddenRes.Tasks))
	}

	// 7. Torrent upload parsing
	var mbuf bytes.Buffer
	mw := multipart.NewWriter(&mbuf)
	fw, _ := mw.CreateFormFile("files", "test.torrent")
	_, _ = fw.Write([]byte("d8:announce4:testee"))
	_ = mw.Close()
	resp = authedReq("POST", "/api/tasks/parse-torrent", &mbuf, mw.FormDataContentType())
	var torRes struct {
		Items []xunlei.ParsedResource `json:"items"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&torRes)
	resp.Body.Close()
	if len(torRes.Items) != 1 || torRes.Items[0].URL != "magnet:?xt=urn:btih:fromtorrent" {
		t.Fatalf("unexpected torrent parse result: %+v", torRes.Items)
	}

	// 7b. Task sub-files and per-file progress
	resp = authedReq("GET", "/api/tasks/files?task_id=t1", nil, "")
	var filesRes struct {
		Files  []xunlei.TaskFile `json:"files"`
		Source string            `json:"source"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&filesRes)
	resp.Body.Close()
	if filesRes.Source != "live" || len(filesRes.Files) != 2 || filesRes.Files[1].Progress != 42 {
		t.Fatalf("unexpected task files response: %+v", filesRes)
	}

	// 7c. Multi-file BT parsing (recursive flatten) & partial sub_file_index creation
	resp = authedReq("POST", "/api/tasks/parse", strings.NewReader(`{"urls":["magnet:?xt=urn:btih:multibt"]}`), "application/json")
	var multiParse struct {
		Items []xunlei.ParsedResource `json:"items"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&multiParse)
	resp.Body.Close()
	if len(multiParse.Items) != 1 || len(multiParse.Items[0].SubFiles) != 2 || multiParse.Items[0].SubFiles[1].Path != "Subs/S01E01.srt" {
		t.Fatalf("unexpected multi-file parse: %+v", multiParse.Items)
	}

	resp = authedReq("POST", "/api/tasks/batch-create", strings.NewReader(`{
		"items": [{
			"url": "magnet:?xt=urn:btih:multibt",
			"name": "Season1.Pack",
			"file_name": "Season1.Pack",
			"file_size": 2048,
			"file_count": 1,
			"sub_file_index": "0"
		}],
		"parent_folder_id": "dir1"
	}`), "application/json")
	var partialCreate struct {
		Succeeded int `json:"succeeded"`
		Results   []struct {
			TaskID string `json:"task_id"`
		} `json:"results"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&partialCreate)
	resp.Body.Close()
	if partialCreate.Succeeded != 1 || len(partialCreate.Results) != 1 {
		t.Fatalf("expected partial sub_file_index creation ok, got %+v", partialCreate)
	}
	mock.mu.Lock()
	createdObj := mock.tasks[partialCreate.Results[0].TaskID]
	mock.mu.Unlock()
	if createdObj["params"].(map[string]any)["sub_file_index"] != "0" {
		t.Fatalf("expected sub_file_index=0 forwarded to xunlei, got %+v", createdObj)
	}

	// 8. Pause and delete with local files
	resp = authedReq("POST", "/api/tasks/batch-action", strings.NewReader(`{"action":"pause","ids":["t1"]}`), "application/json")
	resp.Body.Close()
	resp = authedReq("POST", "/api/tasks/batch-action", strings.NewReader(`{"action":"delete","ids":["t1"],"delete_files":true}`), "application/json")
	resp.Body.Close()
	mock.mu.Lock()
	deletedWithFile := mock.deletedFile["t1"]
	mock.mu.Unlock()
	if !deletedWithFile {
		t.Fatal("expected t1 to be deleted with local files via PATCH delete")
	}

	// 9. Native proxy works when authenticated
	resp = authedReq("GET", "/native/", nil, "")
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Native Xunlei OK") {
		t.Fatalf("expected native proxy OK, got status=%d body=%s", resp.StatusCode, string(raw))
	}
}
