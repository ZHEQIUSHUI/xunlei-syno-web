package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"xunlei-web/internal/store"
)

const (
	CookieName         = "xlweb_session"
	hashIterations     = 120000
	defaultSessionDays = 1
	rememberDays       = 30
	maxFailedAttempts  = 8
	lockoutWindow      = 5 * time.Minute
)

var (
	ErrInvalidPassword = errors.New("密码错误")
	ErrRateLimited     = errors.New("尝试次数过多，请稍后再试")
)

type attemptRecord struct {
	count   int
	resetAt time.Time
}

type Manager struct {
	store    *store.Store
	mu       sync.Mutex
	attempts map[string]*attemptRecord
}

// NewManager initializes password and session secrets.
// If the user has not changed the password in the UI yet, envPassword takes effect on startup.
func NewManager(st *store.Store, envPassword string) (*Manager, error) {
	salt, hash, secret, custom := st.GetAuthState()
	changed := false

	if secret == "" {
		b, err := randomHex(32)
		if err != nil {
			return nil, err
		}
		secret = b
		changed = true
	}

	if hash == "" || (!custom && envPassword != "") {
		if envPassword == "" {
			envPassword = "admin"
		}
		if !custom {
			s, err := randomHex(16)
			if err != nil {
				return nil, err
			}
			salt = s
			hash = derivePasswordHash(envPassword, salt)
			changed = true
		}
	}

	if changed {
		if err := st.SetAuthState(salt, hash, secret, custom); err != nil {
			return nil, err
		}
	}

	return &Manager{
		store:    st,
		attempts: make(map[string]*attemptRecord),
	}, nil
}

func randomHex(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// derivePasswordHash runs iterated HMAC-SHA256 (PBKDF2-like stretching) using Go stdlib only.
func derivePasswordHash(password, salt string) string {
	key := []byte(password)
	cur := []byte(salt)
	for i := 0; i < hashIterations; i++ {
		mac := hmac.New(sha256.New, key)
		mac.Write(cur)
		cur = mac.Sum(cur[:0])
	}
	return hex.EncodeToString(cur)
}

func (m *Manager) VerifyPassword(clientIP, password string) error {
	if m.isRateLimited(clientIP) {
		return ErrRateLimited
	}
	salt, expectedHash, _, _ := m.store.GetAuthState()
	actualHash := derivePasswordHash(password, salt)
	if subtle.ConstantTimeCompare([]byte(actualHash), []byte(expectedHash)) != 1 {
		m.recordFailure(clientIP)
		return ErrInvalidPassword
	}
	m.clearFailures(clientIP)
	return nil
}

func (m *Manager) ChangePassword(currentPassword, newPassword string) error {
	if len(strings.TrimSpace(newPassword)) < 4 {
		return errors.New("新密码长度至少为 4 位")
	}
	salt, expectedHash, _, _ := m.store.GetAuthState()
	if subtle.ConstantTimeCompare([]byte(derivePasswordHash(currentPassword, salt)), []byte(expectedHash)) != 1 {
		return ErrInvalidPassword
	}
	newSalt, err := randomHex(16)
	if err != nil {
		return err
	}
	newSecret, err := randomHex(32)
	if err != nil {
		return err
	}
	newHash := derivePasswordHash(newPassword, newSalt)
	return m.store.SetAuthState(newSalt, newHash, newSecret, true)
}

func (m *Manager) IssueCookie(w http.ResponseWriter, r *http.Request, remember bool) error {
	_, _, secret, _ := m.store.GetAuthState()
	ttl := time.Duration(defaultSessionDays) * 24 * time.Hour
	if remember {
		ttl = time.Duration(rememberDays) * 24 * time.Hour
	}
	exp := time.Now().Add(ttl).Unix()
	nonce, err := randomHex(12)
	if err != nil {
		return err
	}
	payload := fmt.Sprintf("%d.%s", exp, nonce)
	sig := signPayload(payload, secret)
	val := base64.RawURLEncoding.EncodeToString([]byte(payload + "." + sig))

	isHTTPS := r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    val,
		Path:     "/",
		Expires:  time.Unix(exp, 0),
		MaxAge:   int(ttl.Seconds()),
		HttpOnly: true,
		Secure:   isHTTPS,
		SameSite: http.SameSiteLaxMode,
	})
	return nil
}

func (m *Manager) ClearCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Expires:  time.Unix(0, 0),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

func (m *Manager) IsAuthenticated(r *http.Request) bool {
	c, err := r.Cookie(CookieName)
	if err != nil || c.Value == "" {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(c.Value)
	if err != nil {
		return false
	}
	parts := strings.Split(string(raw), ".")
	if len(parts) != 3 {
		return false
	}
	exp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return false
	}
	payload := parts[0] + "." + parts[1]
	_, _, secret, _ := m.store.GetAuthState()
	expectedSig := signPayload(payload, secret)
	return subtle.ConstantTimeCompare([]byte(parts[2]), []byte(expectedSig)) == 1
}

func signPayload(payload, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

func (m *Manager) isRateLimited(ip string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.attempts[ip]
	if !ok {
		return false
	}
	if time.Now().After(rec.resetAt) {
		delete(m.attempts, ip)
		return false
	}
	return rec.count >= maxFailedAttempts
}

func (m *Manager) recordFailure(ip string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	rec, ok := m.attempts[ip]
	if !ok || now.After(rec.resetAt) {
		m.attempts[ip] = &attemptRecord{count: 1, resetAt: now.Add(lockoutWindow)}
		return
	}
	rec.count++
}

func (m *Manager) clearFailures(ip string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.attempts, ip)
}

func ClientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if idx := strings.Index(xff, ","); idx > 0 {
			return strings.TrimSpace(xff[:idx])
		}
		return strings.TrimSpace(xff)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
