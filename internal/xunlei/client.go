package xunlei

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	ErrNotLoggedIn      = errors.New("官方迅雷尚未登录账号，请先在「更多 → 原生迅雷界面」扫码登录")
	ErrSocketUnavailable = errors.New("无法连接群晖迅雷 Socket")
	uiAuthRe            = regexp.MustCompile(`function\s+uiauth\s*\([^)]*\)\s*\{\s*return\s*["']([^"']+)["']`)
)

const (
	TaskTypeDownloadURL = "user#download-url"
	TaskTypeDownload    = "user#download"
	TaskTypeRunner      = "user#runner"
)

type Client struct {
	target     string // unix path or http(s)://host:port
	isUnix     bool
	httpClient *http.Client
	transport  *http.Transport

	mu          sync.RWMutex
	panAuth     string
	deviceSpace string
	deviceName  string
	diskTotal   int64
	diskUsed    int64
}

// NewClient creates a client talking to either a Unix domain socket path
// (e.g. "/var/packages/pan-xunlei-com/target/var/pan-xunlei-com.sock" or "unix:///...")
// or an HTTP base URL (useful for local development/testing).
func NewClient(endpoint string) *Client {
	ep := strings.TrimSpace(endpoint)
	isUnix := true
	if strings.HasPrefix(ep, "http://") || strings.HasPrefix(ep, "https://") {
		isUnix = false
		ep = strings.TrimRight(ep, "/")
	} else {
		ep = strings.TrimPrefix(ep, "unix://")
	}

	tr := &http.Transport{
		MaxIdleConns:        16,
		IdleConnTimeout:     60 * time.Second,
		DisableCompression:  false,
		ForceAttemptHTTP2:   false,
	}
	if isUnix {
		sockPath := ep
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		}
	}

	return &Client{
		target:    ep,
		isUnix:    isUnix,
		transport: tr,
		httpClient: &http.Client{
			Transport: tr,
			Timeout:   30 * time.Second,
		},
	}
}

type SocketStatus struct {
	Endpoint  string `json:"endpoint"`
	Available bool   `json:"available"`
	Message   string `json:"message,omitempty"`
}

func (c *Client) CheckSocket() SocketStatus {
	st := SocketStatus{Endpoint: c.target}
	if !c.isUnix {
		st.Available = true
		return st
	}
	fi, err := os.Stat(c.target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			st.Message = "未找到迅雷 Socket 文件，请确认群晖官方迅雷套件已启动且容器挂载路径正确"
		} else {
			st.Message = fmt.Sprintf("检查 Socket 失败: %v", err)
		}
		return st
	}
	if fi.Mode()&os.ModeSocket == 0 {
		st.Message = "挂载路径不是有效的 Unix Socket 文件"
		return st
	}
	conn, err := net.DialTimeout("unix", c.target, 2*time.Second)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			st.Message = "无权限连接迅雷 Socket，请检查容器运行用户权限或宿主机 Socket 权限"
		} else {
			st.Message = fmt.Sprintf("连接迅雷 Socket 失败: %v", err)
		}
		return st
	}
	_ = conn.Close()
	st.Available = true
	return st
}

func (c *Client) baseURL() string {
	if c.isUnix {
		return "http://unix"
	}
	return c.target
}

// getPanAuth fetches and caches the uiauth token embedded by xunlei-pan-cli in index.html.
func (c *Client) getPanAuth(ctx context.Context, forceRefresh bool) (string, error) {
	if !forceRefresh {
		c.mu.RLock()
		tok := c.panAuth
		c.mu.RUnlock()
		if tok != "" {
			return tok, nil
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL()+"/", nil)
	if err != nil {
		return "", err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrSocketUnavailable, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return "", err
	}
	m := uiAuthRe.FindSubmatch(body)
	var tok string
	if len(m) >= 2 {
		tok = string(m[1])
	}
	c.mu.Lock()
	c.panAuth = tok
	c.mu.Unlock()
	return tok, nil
}

type apiError struct {
	StatusCode int
	Code       string `json:"error"`
	Desc       string `json:"error_description"`
	Message    string `json:"message"`
	Raw        string
}

func (e *apiError) Error() string {
	if e.Desc != "" {
		return e.Desc
	}
	if e.Message != "" {
		return e.Message
	}
	if e.Code != "" {
		return e.Code
	}
	return fmt.Sprintf("迅雷接口错误 (HTTP %d)", e.StatusCode)
}

func (c *Client) doJSON(ctx context.Context, method, relPath string, query url.Values, payload any, space string, out any) error {
	return c.doJSONWithRetry(ctx, method, relPath, query, payload, space, out, false)
}

func (c *Client) doJSONWithRetry(ctx context.Context, method, relPath string, query url.Values, payload any, space string, out any, retried bool) error {
	tok, err := c.getPanAuth(ctx, retried)
	if err != nil {
		return err
	}

	// Match official Xunlei frontend behavior: PATCH and DELETE are tunnelled via POST /method/<m>/...
	httpMethod := method
	reqPath := strings.TrimPrefix(relPath, "/")
	switch strings.ToUpper(method) {
	case http.MethodPatch:
		httpMethod = http.MethodPost
		reqPath = "method/patch/" + reqPath
	case http.MethodDelete:
		httpMethod = http.MethodPost
		reqPath = "method/delete/" + reqPath
	}

	q := url.Values{}
	for k, vs := range query {
		for _, v := range vs {
			q.Add(k, v)
		}
	}
	if tok != "" && q.Get("pan_auth") == "" {
		q.Set("pan_auth", tok)
	}
	// Official local NAS UI leaves Device-Space / device_space empty when talking to the local daemon;
	// target space is passed explicitly via `space` query param or JSON body.
	if q.Get("device_space") == "" {
		q.Set("device_space", "")
	}

	fullURL := c.baseURL() + "/" + reqPath
	if encoded := q.Encode(); encoded != "" {
		fullURL += "?" + encoded
	}

	var bodyReader io.Reader
	if payload != nil && httpMethod != http.MethodGet && httpMethod != http.MethodHead {
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}

	req, err := http.NewRequestWithContext(ctx, httpMethod, fullURL, bodyReader)
	if err != nil {
		return err
	}
	if tok != "" {
		req.Header.Set("pan-auth", tok)
	}
	req.Header.Set("Device-Space", "")
	if bodyReader != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrSocketUnavailable, err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	if err != nil {
		return err
	}

	if (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) && !retried {
		return c.doJSONWithRetry(ctx, method, relPath, query, payload, space, out, true)
	}

	if resp.StatusCode >= 400 {
		ae := &apiError{StatusCode: resp.StatusCode, Raw: string(respBody)}
		_ = json.Unmarshal(respBody, ae)
		if strings.EqualFold(ae.Code, "unauthenticated") {
			return ErrNotLoggedIn
		}
		return ae
	}

	if out != nil && len(bytes.TrimSpace(respBody)) > 0 {
		if err := json.Unmarshal(respBody, out); err != nil {
			return fmt.Errorf("解析迅雷响应失败: %w", err)
		}
	}
	return nil
}

// RawTask reflects the JSON structure returned by Xunlei's /drive/v1/tasks API.
type RawTask struct {
	ID          string            `json:"id"`
	Kind        string            `json:"kind"`
	Name        string            `json:"name"`
	FileName    string            `json:"file_name"`
	FileID      string            `json:"file_id"`
	Type        string            `json:"type"`
	Phase       string            `json:"phase"`
	Space       string            `json:"space"`
	Progress    json.RawMessage   `json:"progress"`
	FileSize    json.RawMessage   `json:"file_size"`
	Message     string            `json:"message"`
	CreatedTime string            `json:"created_time"`
	UpdatedTime string            `json:"updated_time"`
	Params      map[string]any    `json:"params"`
}

// Task is the clean normalized view returned by our API.
type Task struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	FileName         string `json:"file_name"`
	FileID           string `json:"file_id"`
	Type             string `json:"type"`
	Space            string `json:"space"`
	Phase            string `json:"phase"`     // running, pending, paused, complete, error
	RawPhase         string `json:"raw_phase"` // PHASE_TYPE_*
	Progress         int    `json:"progress"`  // 0..100
	FileSize         int64  `json:"file_size"`
	DownloadSize     int64  `json:"download_size"`
	Speed            int64  `json:"speed"`
	SpeedupSpeed     int64  `json:"speedup_speed"`
	ETA              int64  `json:"eta"` // seconds, -1 if unknown
	URL              string `json:"url"`
	ParentFolderID   string `json:"parent_folder_id"`
	ParentFolderPath string `json:"parent_folder_path"`
	RealPath         string `json:"real_path"`
	SubFileIndex     string `json:"sub_file_index"`
	TotalFileCount   int    `json:"total_file_count"`
	Message          string `json:"message"`
	CreatedTime      string `json:"created_time"`
	UpdatedTime      string `json:"updated_time"`
	Hidden           bool   `json:"hidden"`
}

func parseFlexibleInt64(raw json.RawMessage) int64 {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return 0
	}
	s = strings.Trim(s, `"`)
	if v, err := strconv.ParseInt(s, 10, 64); err == nil {
		return v
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return int64(f)
	}
	return 0
}

func paramStr(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return strconv.FormatInt(int64(x), 10)
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}

func paramInt64(m map[string]any, key string) int64 {
	s := paramStr(m, key)
	if s == "" {
		return 0
	}
	if v, err := strconv.ParseInt(s, 10, 64); err == nil {
		return v
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return int64(f)
	}
	return 0
}

func normalizePhase(raw string) string {
	switch raw {
	case "PHASE_TYPE_RUNNING":
		return "running"
	case "PHASE_TYPE_PENDING":
		return "pending"
	case "PHASE_TYPE_PAUSED":
		return "paused"
	case "PHASE_TYPE_COMPLETE":
		return "complete"
	case "PHASE_TYPE_ERROR":
		return "error"
	default:
		return "pending"
	}
}

func normalizeTask(rt RawTask) Task {
	name := rt.Name
	if name == "" {
		name = rt.FileName
	}
	fileSize := parseFlexibleInt64(rt.FileSize)
	progress := int(parseFlexibleInt64(rt.Progress))
	if progress == 0 {
		if p := int(paramInt64(rt.Params, "progress")); p > 0 {
			progress = p
		}
	}
	phase := normalizePhase(rt.Phase)
	if phase == "complete" {
		progress = 100
	}
	if progress > 100 {
		progress = 100
	}
	if progress < 0 {
		progress = 0
	}

	dlSize := paramInt64(rt.Params, "download_size")
	if dlSize == 0 && fileSize > 0 && progress > 0 {
		dlSize = fileSize * int64(progress) / 100
	}
	if phase == "complete" && fileSize > 0 {
		dlSize = fileSize
	}

	speed := paramInt64(rt.Params, "speed")
	speedup := paramInt64(rt.Params, "speedup_speed")
	eta := int64(-1)
	if phase == "running" && speed > 0 && fileSize > dlSize {
		eta = (fileSize - dlSize) / speed
	}

	realPath := paramStr(rt.Params, "real_path")
	if realPath == "" {
		realPath = paramStr(rt.Params, "RealPath")
	}

	fileID := rt.FileID
	if fileID == "" {
		fileID = paramStr(rt.Params, "file_id")
	}

	return Task{
		ID:               rt.ID,
		Name:             name,
		FileName:         rt.FileName,
		FileID:           fileID,
		Type:             rt.Type,
		Space:            rt.Space,
		Phase:            phase,
		RawPhase:         rt.Phase,
		Progress:         progress,
		FileSize:         fileSize,
		DownloadSize:     dlSize,
		Speed:            speed,
		SpeedupSpeed:     speedup,
		ETA:              eta,
		URL:              paramStr(rt.Params, "url"),
		ParentFolderID:   paramStr(rt.Params, "parent_folder_id"),
		ParentFolderPath: paramStr(rt.Params, "parent_folder_path"),
		RealPath:         realPath,
		SubFileIndex:     paramStr(rt.Params, "sub_file_index"),
		TotalFileCount:   int(paramInt64(rt.Params, "total_file_count")),
		Message:          rt.Message,
		CreatedTime:      rt.CreatedTime,
		UpdatedTime:      rt.UpdatedTime,
	}
}

type tasksResp struct {
	Tasks         []RawTask `json:"tasks"`
	NextPageToken string    `json:"next_page_token"`
	ExpiresIn     int       `json:"expires_in"`
}

type DeviceInfo struct {
	Space      string `json:"space"`
	DeviceName string `json:"device_name"`
	LoggedIn   bool   `json:"logged_in"`
}

type watchInfoResp struct {
	Target      string `json:"target"`
	ProductName string `json:"product_name"`
	User        struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"user"`
	Downloads []struct {
		Path  string          `json:"path"`
		Usage json.RawMessage `json:"usage"`
		Limit json.RawMessage `json:"limit"`
	} `json:"downloads"`
}

func (c *Client) GetDeviceInfo(ctx context.Context, forceRefresh bool) (DeviceInfo, error) {
	if !forceRefresh {
		c.mu.RLock()
		sp, name := c.deviceSpace, c.deviceName
		c.mu.RUnlock()
		if sp != "" {
			return DeviceInfo{Space: sp, DeviceName: name, LoggedIn: true}, nil
		}
	}

	// 1. Primary method matching official Xunlei web UI: POST /device/info/watch?space=
	// This always returns THIS local Synology NAS's exact target space (even if the account has multiple devices).
	wq := url.Values{}
	wq.Set("space", "")
	var wresp watchInfoResp
	if err := c.doJSON(ctx, http.MethodPost, "device/info/watch", wq, map[string]any{}, "", &wresp); err == nil && wresp.Target != "" {
		loggedIn := wresp.User.ID != "" && wresp.User.ID != "0"
		name := wresp.ProductName
		if wresp.User.Name != "" {
			if name != "" {
				name = name + " · " + wresp.User.Name
			} else {
				name = wresp.User.Name
			}
		}
		var diskTotal, diskUsed int64
		if len(wresp.Downloads) > 0 {
			diskTotal = parseFlexibleInt64(wresp.Downloads[0].Limit)
			diskUsed = parseFlexibleInt64(wresp.Downloads[0].Usage)
		}
		log.Printf("[xunlei] watch device ok: target=%s product=%q user_id=%q logged_in=%v", wresp.Target, wresp.ProductName, wresp.User.ID, loggedIn)
		if !loggedIn {
			return DeviceInfo{Space: wresp.Target, DeviceName: name, LoggedIn: false}, ErrNotLoggedIn
		}
		c.mu.Lock()
		c.deviceSpace = wresp.Target
		c.deviceName = name
		c.diskTotal = diskTotal
		c.diskUsed = diskUsed
		c.mu.Unlock()
		return DeviceInfo{Space: wresp.Target, DeviceName: name, LoggedIn: true}, nil
	} else if err != nil {
		log.Printf("[xunlei] device/info/watch fallback to runner: %v", err)
	}

	// 2. Fallback: GET /drive/v1/tasks?type=user#runner
	q := url.Values{}
	q.Set("type", TaskTypeRunner)
	var resp tasksResp
	if err := c.doJSON(ctx, http.MethodGet, "drive/v1/tasks", q, nil, "", &resp); err != nil {
		if errors.Is(err, ErrNotLoggedIn) {
			return DeviceInfo{LoggedIn: false}, ErrNotLoggedIn
		}
		return DeviceInfo{}, err
	}

	for _, t := range resp.Tasks {
		target := paramStr(t.Params, "target")
		if target == "" {
			target = t.Space
		}
		if target != "" {
			name := t.Name
			if name == "" {
				name = paramStr(t.Params, "device_name")
			}
			c.mu.Lock()
			c.deviceSpace = target
			c.deviceName = name
			c.mu.Unlock()
			log.Printf("[xunlei] runner fallback ok: target=%s name=%q", target, name)
			return DeviceInfo{Space: target, DeviceName: name, LoggedIn: true}, nil
		}
	}

	return DeviceInfo{LoggedIn: false}, ErrNotLoggedIn
}

func (c *Client) listTasksByFilter(ctx context.Context, space, filtersJSON string) ([]Task, error) {
	var out []Task
	pageToken := ""
	for page := 0; page < 50; page++ {
		q := url.Values{}
		q.Set("space", space)
		q.Set("limit", "100")
		if filtersJSON != "" {
			q.Set("filters", filtersJSON)
		}
		if pageToken != "" {
			q.Set("page_token", pageToken)
		}
		var resp tasksResp
		if err := c.doJSON(ctx, http.MethodGet, "drive/v1/tasks", q, nil, space, &resp); err != nil {
			return nil, err
		}
		for _, rt := range resp.Tasks {
			out = append(out, normalizeTask(rt))
		}
		if resp.NextPageToken == "" {
			break
		}
		pageToken = resp.NextPageToken
	}
	return out, nil
}

func (c *Client) ListTasks(ctx context.Context) ([]Task, DeviceInfo, error) {
	dev, err := c.GetDeviceInfo(ctx, false)
	if err != nil {
		return nil, dev, err
	}

	// Match official Xunlei UI: query active/paused/error ("ing") and completed ("done") separately, then merge.
	ingFilter := `{"phase":{"in":"PHASE_TYPE_PENDING,PHASE_TYPE_RUNNING,PHASE_TYPE_PAUSED,PHASE_TYPE_ERROR"},"type":{"in":"user#download-url,user#download"}}`
	doneFilter := `{"phase":{"in":"PHASE_TYPE_COMPLETE"},"type":{"in":"user#download-url,user#download"}}`

	ingTasks, err := c.listTasksByFilter(ctx, dev.Space, ingFilter)
	if err != nil {
		log.Printf("[xunlei] list ing tasks failed (space=%s): %v", dev.Space, err)
		return nil, dev, err
	}
	doneTasks, err := c.listTasksByFilter(ctx, dev.Space, doneFilter)
	if err != nil {
		log.Printf("[xunlei] list done tasks failed (space=%s): %v", dev.Space, err)
		return nil, dev, err
	}

	seen := make(map[string]bool, len(ingTasks)+len(doneTasks))
	all := make([]Task, 0, len(ingTasks)+len(doneTasks))
	for _, t := range ingTasks {
		if !seen[t.ID] {
			seen[t.ID] = true
			all = append(all, t)
		}
	}
	for _, t := range doneTasks {
		if !seen[t.ID] {
			seen[t.ID] = true
			all = append(all, t)
		}
	}
	return all, dev, nil
}

// OperateTask performs pause, running (resume), or delete (delete task + local files).
func (c *Client) OperateTask(ctx context.Context, id, space, taskType, action string) error {
	if space == "" {
		dev, err := c.GetDeviceInfo(ctx, false)
		if err != nil {
			return err
		}
		space = dev.Space
	}
	if taskType == "" {
		taskType = TaskTypeDownloadURL
	}
	specBytes, _ := json.Marshal(map[string]string{"phase": action})
	body := map[string]any{
		"space": space,
		"type":  taskType,
		"id":    id,
		"set_params": map[string]any{
			"spec": string(specBytes),
		},
	}
	return c.doJSON(ctx, http.MethodPatch, "drive/v1/task", nil, body, space, nil)
}

// DeleteTasks removes task records without deleting local files.
func (c *Client) DeleteTasks(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	dev, err := c.GetDeviceInfo(ctx, false)
	if err != nil {
		return err
	}
	q := url.Values{}
	q.Set("space", dev.Space)
	for _, id := range ids {
		q.Add("task_ids", id)
	}
	return c.doJSON(ctx, http.MethodDelete, "drive/v1/tasks", q, map[string]any{}, dev.Space, nil)
}

type ResourceFile struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	FileSize  int64  `json:"file_size"`
	FileIndex int    `json:"file_index"`
	MimeType  string `json:"mime_type"`
	Selected  bool   `json:"selected"`
}

type ParsedResource struct {
	URL        string         `json:"url"`
	Name       string         `json:"name"`
	FileName   string         `json:"file_name"`
	FileSize   int64          `json:"file_size"`
	FileCount  int            `json:"file_count"`
	MimeType   string         `json:"mime_type"`
	IsDir      bool           `json:"is_dir"`
	SubFiles   []ResourceFile `json:"sub_files,omitempty"`
	Error      string         `json:"error,omitempty"`
}

type rawResourceItem struct {
	Name      string          `json:"name"`
	FileName  string          `json:"file_name"`
	FileSize  json.RawMessage `json:"file_size"`
	FileCount json.RawMessage `json:"file_count"`
	FileIndex json.RawMessage `json:"file_index"`
	MimeType  string          `json:"mime_type"`
	URL       string          `json:"url"`
	IsDir     bool            `json:"is_dir"`
	Dir       *struct {
		Resources     []rawResourceItem `json:"resources"`
		NextPageToken string            `json:"next_page_token"`
	} `json:"dir"`
}

type resourceListResp struct {
	ListID string `json:"list_id"`
	List   *struct {
		Resources []rawResourceItem `json:"resources"`
	} `json:"list"`
}

type resourceListPageResp struct {
	List *struct {
		Resources     []rawResourceItem `json:"resources"`
		NextPageToken string            `json:"next_page_token"`
	} `json:"list"`
}

func flattenResourceFiles(items []rawResourceItem, prefix string, nextIdx *int) []ResourceFile {
	var out []ResourceFile
	for _, sf := range items {
		name := strings.TrimSpace(sf.Name)
		if name == "" {
			name = strings.TrimSpace(sf.FileName)
		}
		relPath := name
		if prefix != "" && name != "" {
			relPath = prefix + "/" + name
		}
		if sf.Dir != nil && len(sf.Dir.Resources) > 0 {
			out = append(out, flattenResourceFiles(sf.Dir.Resources, relPath, nextIdx)...)
			continue
		}
		fi := int(parseFlexibleInt64(sf.FileIndex))
		if len(bytes.TrimSpace(sf.FileIndex)) == 0 {
			fi = *nextIdx
		}
		*nextIdx++
		out = append(out, ResourceFile{
			Name:      name,
			Path:      relPath,
			FileSize:  parseFlexibleInt64(sf.FileSize),
			FileIndex: fi,
			MimeType:  sf.MimeType,
			Selected:  true,
		})
	}
	return out
}

func (c *Client) ParseURL(ctx context.Context, rawURL string) ParsedResource {
	u := strings.TrimSpace(rawURL)
	res := ParsedResource{URL: u}
	if u == "" {
		res.Error = "链接为空"
		return res
	}
	dev, err := c.GetDeviceInfo(ctx, false)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	var resp resourceListResp
	err = c.doJSON(ctx, http.MethodPost, "drive/v1/resource/list", nil, map[string]any{
		"page_size": 2000,
		"urls":      u,
	}, dev.Space, &resp)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	if resp.List == nil || len(resp.List.Resources) == 0 {
		res.Error = "未解析到有效资源"
		return res
	}
	item := resp.List.Resources[0]
	res.Name = strings.TrimSpace(item.Name)
	if res.Name == "" {
		res.Name = strings.TrimSpace(item.FileName)
	}
	res.FileName = strings.TrimSpace(item.FileName)
	if res.FileName == "" {
		res.FileName = res.Name
	}
	res.FileSize = parseFlexibleInt64(item.FileSize)
	res.FileCount = int(parseFlexibleInt64(item.FileCount))
	res.MimeType = item.MimeType
	if item.URL != "" {
		res.URL = item.URL
	}
	if item.Dir != nil && len(item.Dir.Resources) > 0 {
		res.IsDir = true
		allRaw := append([]rawResourceItem(nil), item.Dir.Resources...)
		nextTok := item.Dir.NextPageToken
		for page := 0; nextTok != "" && resp.ListID != "" && page < 20; page++ {
			pq := url.Values{}
			pq.Set("page_token", nextTok)
			var pageResp resourceListPageResp
			if err := c.doJSON(ctx, http.MethodGet, "drive/v1/resource/list/"+url.PathEscape(resp.ListID), pq, nil, dev.Space, &pageResp); err != nil || pageResp.List == nil || len(pageResp.List.Resources) == 0 {
				break
			}
			allRaw = append(allRaw, pageResp.List.Resources...)
			nextTok = pageResp.List.NextPageToken
		}
		idxCounter := 0
		res.SubFiles = flattenResourceFiles(allRaw, "", &idxCounter)
		if res.FileCount == 0 {
			res.FileCount = len(res.SubFiles)
		}
	} else if res.FileCount == 0 {
		res.FileCount = 1
	}
	log.Printf("[xunlei] parse url ok: name=%q file_count=%d sub_files=%d is_dir=%v", res.Name, res.FileCount, len(res.SubFiles), res.IsDir)
	return res
}

type btInfoResp struct {
	URL  string `json:"url"`
	Name string `json:"name"`
}

// UploadTorrent uploads a .torrent file to /device/btinfo and returns its parsed magnet URL & resource metadata.
func (c *Client) UploadTorrent(ctx context.Context, filename string, data []byte) (ParsedResource, error) {
	tok, err := c.getPanAuth(ctx, false)
	if err != nil {
		return ParsedResource{}, err
	}
	if _, err := c.GetDeviceInfo(ctx, false); err != nil {
		return ParsedResource{}, err
	}

	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		return ParsedResource{}, err
	}
	if _, err := fw.Write(data); err != nil {
		return ParsedResource{}, err
	}
	if tok != "" {
		_ = mw.WriteField("pan-auth", tok)
	}
	if err := mw.Close(); err != nil {
		return ParsedResource{}, err
	}

	q := url.Values{}
	if tok != "" {
		q.Set("pan_auth", tok)
	}
	q.Set("device_space", "")
	fullURL := c.baseURL() + "/device/btinfo?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fullURL, &buf)
	if err != nil {
		return ParsedResource{}, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if tok != "" {
		req.Header.Set("pan-auth", tok)
	}
	req.Header.Set("Device-Space", "")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return ParsedResource{}, fmt.Errorf("%w: %v", ErrSocketUnavailable, err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return ParsedResource{}, err
	}
	if resp.StatusCode >= 400 {
		ae := &apiError{StatusCode: resp.StatusCode, Raw: string(respBody)}
		_ = json.Unmarshal(respBody, ae)
		return ParsedResource{}, ae
	}
	var bt btInfoResp
	if err := json.Unmarshal(respBody, &bt); err != nil {
		return ParsedResource{}, err
	}
	if bt.URL == "" {
		return ParsedResource{}, errors.New("种子解析未返回磁力链接")
	}
	parsed := c.ParseURL(ctx, bt.URL)
	if parsed.Name == "" {
		parsed.Name = strings.TrimSuffix(filename, ".torrent")
	}
	return parsed, nil
}

type CreateTaskInput struct {
	URL              string `json:"url"`
	Name             string `json:"name"`
	FileName         string `json:"file_name"`
	FileSize         int64  `json:"file_size"`
	FileCount        int    `json:"file_count"`
	SubFileIndex     string `json:"sub_file_index"`
	ParentFolderID   string `json:"parent_folder_id"`
	ParentFolderPath string `json:"parent_folder_path"`
	MimeType         string `json:"mime_type"`
}

type createTaskResp struct {
	Task *RawTask `json:"task"`
	ID   string   `json:"id"`
}

func (c *Client) CreateURLTask(ctx context.Context, in CreateTaskInput) (Task, error) {
	dev, err := c.GetDeviceInfo(ctx, false)
	if err != nil {
		return Task{}, err
	}
	name := strings.TrimSpace(strings.ReplaceAll(in.Name, "\n", ""))
	fileName := strings.TrimSpace(strings.ReplaceAll(in.FileName, "\n", ""))
	if name == "" {
		name = fileName
	}
	if name == "" {
		name = "unnamed"
	}
	if fileName == "" {
		fileName = name
	}

	params := map[string]any{
		"target":           dev.Space,
		"url":              strings.TrimSpace(in.URL),
		"total_file_count": strconv.Itoa(maxInt(in.FileCount, 1)),
		"parent_folder_id": in.ParentFolderID,
		"mime_type":        in.MimeType,
	}
	if in.ParentFolderPath != "" {
		params["parent_folder_path"] = in.ParentFolderPath
	}
	if in.SubFileIndex != "" {
		params["sub_file_index"] = in.SubFileIndex
	}

	body := map[string]any{
		"type":      TaskTypeDownloadURL,
		"name":      name,
		"file_name": fileName,
		"file_size": strconv.FormatInt(in.FileSize, 10),
		"space":     dev.Space,
		"params":    params,
	}

	var resp createTaskResp
	if err := c.doJSON(ctx, http.MethodPost, "drive/v1/task", nil, body, dev.Space, &resp); err != nil {
		return Task{}, err
	}
	if resp.Task != nil {
		return normalizeTask(*resp.Task), nil
	}
	return Task{
		ID:       resp.ID,
		Name:     name,
		FileName: fileName,
		FileSize: in.FileSize,
		URL:      in.URL,
		Space:    dev.Space,
		Type:     TaskTypeDownloadURL,
		Phase:    "pending",
	}, nil
}

type DownloadFolder struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Path     string `json:"path"`
	IsWrite  bool   `json:"is_write"`
	ParentID string `json:"parent_id"`
}

type rawDownloadPath struct {
	FileID   string `json:"file_id"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Path     string `json:"path"`
	RealPath string `json:"real_path"`
}

type rawFilesResp struct {
	Files []struct {
		ID       string          `json:"id"`
		Name     string          `json:"name"`
		Kind     string          `json:"kind"`
		ParentID string          `json:"parent_id"`
		Phase    string          `json:"phase"`
		Size     json.RawMessage `json:"size"`
		MimeType string          `json:"mime_type"`
		Params   map[string]any  `json:"params"`
	} `json:"files"`
	NextPageToken string `json:"next_page_token"`
}

// TaskFile represents an individual file or subfolder inside a Xunlei task, including per-file progress.
type TaskFile struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Kind         string `json:"kind"`
	IsDir        bool   `json:"is_dir"`
	Size         int64  `json:"size"`
	DownloadSize int64  `json:"download_size"`
	Progress     int    `json:"progress"`
	Phase        string `json:"phase"`
	MimeType     string `json:"mime_type"`
	RealPath     string `json:"real_path"`
}

func (c *Client) ListTaskFiles(ctx context.Context, parentID, space string) ([]TaskFile, error) {
	if space == "" {
		dev, err := c.GetDeviceInfo(ctx, false)
		if err != nil {
			return nil, err
		}
		space = dev.Space
	}
	var out []TaskFile
	pageToken := ""
	for page := 0; page < 30; page++ {
		q := url.Values{}
		q.Set("space", space)
		q.Set("parent_id", parentID)
		q.Set("limit", "200")
		if pageToken != "" {
			q.Set("page_token", pageToken)
		}
		var resp rawFilesResp
		if err := c.doJSON(ctx, http.MethodGet, "drive/v1/files", q, nil, space, &resp); err != nil {
			return nil, err
		}
		for _, f := range resp.Files {
			sz := parseFlexibleInt64(f.Size)
			dl := paramInt64(f.Params, "download_size")
			prog := int(paramInt64(f.Params, "progress"))
			phase := normalizePhase(f.Phase)
			if f.Phase == "" {
				if prog >= 100 {
					phase = "complete"
				} else if prog > 0 || dl > 0 {
					phase = "running"
				}
			}
			if phase == "complete" {
				prog = 100
				if dl == 0 && sz > 0 {
					dl = sz
				}
			}
			if prog == 0 && sz > 0 && dl > 0 {
				prog = int(dl * 100 / sz)
			}
			if prog > 100 {
				prog = 100
			}
			realPath := paramStr(f.Params, "RealPath")
			if realPath == "" {
				realPath = paramStr(f.Params, "real_path")
			}
			isDir := f.Kind == "drive#folder" || f.Kind == "drive#task"
			out = append(out, TaskFile{
				ID:           f.ID,
				Name:         f.Name,
				Kind:         f.Kind,
				IsDir:        isDir,
				Size:         sz,
				DownloadSize: dl,
				Progress:     prog,
				Phase:        phase,
				MimeType:     f.MimeType,
				RealPath:     realPath,
			})
		}
		if resp.NextPageToken == "" {
			break
		}
		pageToken = resp.NextPageToken
	}
	return out, nil
}

func (c *Client) ListDownloadPaths(ctx context.Context) ([]DownloadFolder, error) {
	dev, err := c.GetDeviceInfo(ctx, false)
	if err != nil {
		return nil, err
	}

	seen := make(map[string]bool)
	var result []DownloadFolder

	// 1. Historical / configured download paths
	var hist []rawDownloadPath
	if err := c.doJSON(ctx, http.MethodGet, "device/download_paths", nil, nil, dev.Space, &hist); err == nil {
		for _, h := range hist {
			id := h.FileID
			if id == "" {
				id = h.ID
			}
			p := h.Path
			if p == "" {
				p = h.RealPath
			}
			key := id + "|" + p
			if key == "|" || seen[key] {
				continue
			}
			seen[key] = true
			name := h.Name
			if name == "" {
				name = p
			}
			result = append(result, DownloadFolder{
				ID:      id,
				Name:    name,
				Path:    p,
				IsWrite: true,
			})
		}
	}

	// 2. Root writable folders from Synology device
	folders, err := c.ListFolders(ctx, "")
	if err == nil {
		for _, f := range folders {
			key := f.ID + "|" + f.Path
			if seen[key] {
				continue
			}
			seen[key] = true
			result = append(result, f)
		}
	}
	return result, nil
}

func (c *Client) ListFolders(ctx context.Context, parentID string) ([]DownloadFolder, error) {
	dev, err := c.GetDeviceInfo(ctx, false)
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("space", dev.Space)
	q.Set("parent_id", parentID)
	q.Set("limit", "200")
	q.Set("filters", `{"kind":{"eq":"drive#folder"}}`)
	q.Add("with", "withCategoryDiskMountPath")
	q.Add("with", "withCategoryDownloadPath")

	var resp rawFilesResp
	if err := c.doJSON(ctx, http.MethodGet, "drive/v1/files", q, nil, dev.Space, &resp); err != nil {
		return nil, err
	}
	out := make([]DownloadFolder, 0, len(resp.Files))
	for _, f := range resp.Files {
		realPath := paramStr(f.Params, "RealPath")
		if realPath == "" {
			realPath = paramStr(f.Params, "real_path")
		}
		if realPath == "" {
			realPath = "/" + f.Name
		}
		isWrite := true
		if v := paramStr(f.Params, "is_write"); v != "" {
			isWrite = v == "true"
		}
		out = append(out, DownloadFolder{
			ID:       f.ID,
			Name:     f.Name,
			Path:     realPath,
			IsWrite:  isWrite,
			ParentID: f.ParentID,
		})
	}
	return out, nil
}

type AboutInfo struct {
	QuotaTotal int64 `json:"quota_total"`
	QuotaUsed  int64 `json:"quota_used"`
	QuotaFree  int64 `json:"quota_free"`
}

func (c *Client) GetAbout(ctx context.Context) (AboutInfo, error) {
	c.mu.RLock()
	total, used := c.diskTotal, c.diskUsed
	c.mu.RUnlock()
	if total > 0 {
		free := total - used
		if free < 0 {
			free = 0
		}
		return AboutInfo{QuotaTotal: total, QuotaUsed: used, QuotaFree: free}, nil
	}

	var raw struct {
		Quota struct {
			Limit json.RawMessage `json:"limit"`
			Usage json.RawMessage `json:"usage"`
		} `json:"quota"`
	}
	dev, _ := c.GetDeviceInfo(ctx, false)
	if err := c.doJSON(ctx, http.MethodGet, "drive/v1/about", nil, nil, dev.Space, &raw); err != nil {
		return AboutInfo{}, err
	}
	total = parseFlexibleInt64(raw.Quota.Limit)
	used = parseFlexibleInt64(raw.Quota.Usage)
	free := total - used
	if free < 0 {
		free = 0
	}
	return AboutInfo{QuotaTotal: total, QuotaUsed: used, QuotaFree: free}, nil
}

// NewNativeProxy creates a reverse proxy serving the official Xunlei web UI under prefix (e.g. "/native").
func (c *Client) NewNativeProxy(prefix string) http.Handler {
	targetURL, _ := url.Parse(c.baseURL())
	proxy := httputil.NewSingleHostReverseProxy(targetURL)
	proxy.Transport = c.transport
	origDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		origDirector(req)
		trimmed := strings.TrimPrefix(req.URL.Path, prefix)
		if trimmed == "" {
			trimmed = "/"
		}
		req.URL.Path = trimmed
		req.URL.RawPath = ""
		req.Header.Set("X-Forwarded-Prefix", prefix)
		req.Host = targetURL.Host
	}
	proxy.ModifyResponse = func(resp *http.Response) error {
		if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, prefix) {
			resp.Header.Set("Location", prefix+loc)
		}
		return nil
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = fmt.Fprintf(w, `<!doctype html><html><body style="font-family:sans-serif;padding:2rem;background:#0f172a;color:#e2e8f0"><h2>无法连接群晖原生迅雷服务</h2><p>%s</p><p><a href="/" style="color:#38bdf8">返回管理面板</a></p></body></html>`, err.Error())
	}
	return proxy
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
