package store_test

import (
	"testing"

	"xunlei-web/internal/store"
)

func TestHiddenPersistenceAndPrune(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}

	if err := st.HideTasks([]store.HiddenTask{
		{ID: "a1", Name: "movie1.mkv", FileSize: 1234},
		{ID: "a2", Name: "movie2.mkv", FileSize: 5678},
	}); err != nil {
		t.Fatal(err)
	}

	// Re-open from disk to verify atomic persistence
	st2, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	hm := st2.HiddenMap()
	if len(hm) != 2 || hm["a1"].Name != "movie1.mkv" {
		t.Fatalf("unexpected hidden map after reopen: %+v", hm)
	}

	removed, err := st2.PruneHidden(map[string]struct{}{"a1": {}})
	if err != nil {
		t.Fatal(err)
	}
	if removed != 1 {
		t.Fatalf("expected 1 pruned, got %d", removed)
	}
	if len(st2.HiddenMap()) != 1 {
		t.Fatalf("expected 1 remaining hidden task")
	}
}
