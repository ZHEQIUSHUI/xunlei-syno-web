package auth_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"xunlei-web/internal/auth"
	"xunlei-web/internal/store"
)

func TestPasswordChangeAndRateLimit(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mgr, err := auth.NewManager(st, "init-pass")
	if err != nil {
		t.Fatal(err)
	}

	// Issue a cookie before password change
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	if err := mgr.IssueCookie(w, r, false); err != nil {
		t.Fatal(err)
	}
	oldCookie := w.Result().Cookies()[0]

	reqWithOld := httptest.NewRequest(http.MethodGet, "/api/tasks", nil)
	reqWithOld.AddCookie(oldCookie)
	if !mgr.IsAuthenticated(reqWithOld) {
		t.Fatal("expected old cookie valid before password change")
	}

	// Change password -> rotates session signing secret, invalidating old cookies
	if err := mgr.ChangePassword("init-pass", "new-strong-pass"); err != nil {
		t.Fatalf("change password failed: %v", err)
	}
	if mgr.IsAuthenticated(reqWithOld) {
		t.Fatal("expected old cookie invalidated after password change")
	}

	// Restarting with old env password does NOT overwrite custom UI password
	mgr2, err := auth.NewManager(st, "init-pass")
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr2.VerifyPassword("10.0.0.1", "new-strong-pass"); err != nil {
		t.Fatalf("expected custom password to persist across restarts: %v", err)
	}

	// Rate limiting after repeated failures
	for i := 0; i < 8; i++ {
		if err := mgr2.VerifyPassword("10.0.0.2", "bad"); err != auth.ErrInvalidPassword {
			t.Fatalf("attempt %d: expected ErrInvalidPassword, got %v", i, err)
		}
	}
	if err := mgr2.VerifyPassword("10.0.0.2", "new-strong-pass"); err != auth.ErrRateLimited {
		t.Fatalf("expected ErrRateLimited, got %v", err)
	}
}
