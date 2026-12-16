package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// HiddenTask records metadata for a task hidden in the web UI.
// Hiding only affects presentation in this web app; the underlying Xunlei task continues normally.
type HiddenTask struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	FileSize  int64     `json:"file_size"`
	URL       string    `json:"url,omitempty"`
	HiddenAt  time.Time `json:"hidden_at"`
}

// Preferences holds persisted user UI preferences.
type Preferences struct {
	DefaultFolderID   string `json:"default_folder_id"`
	DefaultFolderPath string `json:"default_folder_path"`
	RefreshSeconds    int    `json:"refresh_seconds"`
}

type stateData struct {
	PasswordSalt   string                 `json:"password_salt"`
	PasswordHash   string                 `json:"password_hash"`
	SessionSecret  string                 `json:"session_secret"`
	HiddenTasks    map[string]*HiddenTask `json:"hidden_tasks"`
	Preferences    Preferences            `json:"preferences"`
	PasswordCustom bool                   `json:"password_custom"`
}

// Store provides thread-safe, crash-safe JSON persistence backed by atomic rename.
type Store struct {
	mu   sync.RWMutex
	path string
	data stateData
}

// Open loads or initializes the state file under dataDir/state.json.
func Open(dataDir string) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	path := filepath.Join(dataDir, "state.json")
	s := &Store{
		path: path,
		data: stateData{
			HiddenTasks: make(map[string]*HiddenTask),
			Preferences: Preferences{
				RefreshSeconds: 5,
			},
		},
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, err
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &s.data); err != nil {
			return nil, err
		}
		if s.data.HiddenTasks == nil {
			s.data.HiddenTasks = make(map[string]*HiddenTask)
		}
		if s.data.Preferences.RefreshSeconds <= 0 {
			s.data.Preferences.RefreshSeconds = 5
		}
	}
	return s, nil
}

func (s *Store) saveLocked() error {
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, s.path)
}

func (s *Store) GetAuthState() (salt, hash, secret string, custom bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.data.PasswordSalt, s.data.PasswordHash, s.data.SessionSecret, s.data.PasswordCustom
}

func (s *Store) SetAuthState(salt, hash, secret string, custom bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.PasswordSalt = salt
	s.data.PasswordHash = hash
	s.data.SessionSecret = secret
	s.data.PasswordCustom = custom
	return s.saveLocked()
}

func (s *Store) SetSessionSecret(secret string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.SessionSecret = secret
	return s.saveLocked()
}

func (s *Store) HideTasks(tasks []HiddenTask) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, t := range tasks {
		if t.ID == "" {
			continue
		}
		existing, ok := s.data.HiddenTasks[t.ID]
		if ok {
			if t.Name != "" {
				existing.Name = t.Name
			}
			if t.FileSize > 0 {
				existing.FileSize = t.FileSize
			}
			if t.URL != "" {
				existing.URL = t.URL
			}
			continue
		}
		cp := t
		if cp.HiddenAt.IsZero() {
			cp.HiddenAt = now
		}
		s.data.HiddenTasks[t.ID] = &cp
	}
	return s.saveLocked()
}

func (s *Store) UnhideTasks(ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		delete(s.data.HiddenTasks, id)
	}
	return s.saveLocked()
}

func (s *Store) HiddenMap() map[string]HiddenTask {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]HiddenTask, len(s.data.HiddenTasks))
	for k, v := range s.data.HiddenTasks {
		if v != nil {
			out[k] = *v
		}
	}
	return out
}

func (s *Store) PruneHidden(existingIDs map[string]struct{}) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	for id := range s.data.HiddenTasks {
		if _, ok := existingIDs[id]; !ok {
			delete(s.data.HiddenTasks, id)
			removed++
		}
	}
	if removed == 0 {
		return 0, nil
	}
	return removed, s.saveLocked()
}

func (s *Store) GetPreferences() Preferences {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.data.Preferences
}

func (s *Store) SetPreferences(p Preferences) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.RefreshSeconds < 0 {
		p.RefreshSeconds = 0
	}
	s.data.Preferences = p
	return s.saveLocked()
}
