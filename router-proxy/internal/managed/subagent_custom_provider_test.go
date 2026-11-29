package managed

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/reflexivity/mecha-developer/router-proxy/internal/store"
	"github.com/stretchr/testify/require"
)

// TestSubagentCustomProviderChildReachesEndpoint is the behavioral gate for a
// subagent launched by a keyless custom-provider agent: the child session must
// reach the configured endpoint with the same wire request as a top-level
// turn (dummy "none" bearer, since the custom provider is keyless) instead of
// failing at credential resolution. Post-fix the child completes against the
// mock endpoint.
func TestSubagentCustomProviderChildReachesEndpoint(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "subagent_custom_provider.db")
	db, err := store.Open(ctx, dbPath, store.Options{})
	require.NoError(t, err)
	defer db.Close()

	var (
		reqMu                sync.Mutex
		reqCount             int
		authorizationHeaders []string
	)
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqMu.Lock()
		reqCount++
		authorizationHeaders = append(authorizationHeaders, r.Header.Get("Authorization"))
		reqMu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, "data: {\"id\":\"chatcmpl-keyless-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"llama3.2\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"Hello from the keyless custom provider.\"},\"finish_reason\":null}]}\n\n")
		fmt.Fprint(w, "data: {\"id\":\"chatcmpl-keyless-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"llama3.2\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer mock.Close()

	// 1. Register a keyless custom provider and its model in the store, then
	//    sync it to the process-wide ai registry exactly like production.
	providerID := "subagent-keyless-e2e"
	provider := store.CustomProviderRecord{
		ID:       providerID,
		Label:    "Subagent Keyless E2E",
		BaseURL:  mock.URL + "/v1",
		Protocol: "openai-compatible",
		Enabled:  true,
		// Keyless: no APIKeyCiphertext.
	}
	models := []store.CustomProviderModelRecord{
		{
			ID:            "llama3.2",
			DisplayName:   "Llama 3.2",
			ContextWindow: 131072,
			MaxTokens:     4096,
			SupportsTools: true,
		},
	}
	require.NoError(t, db.CreateCustomProvider(ctx, provider, models))
	require.NoError(t, SyncCustomModelsToAI(ctx, db))

	// 2. Parent agent runs the keyless custom model (production shape: no
	//    embeddedModelResolver).
	parent := subagentTestParentWithModel(t, db, "parent-keyless-e2e", store.ManagedModel{
		Provider: "custom-" + providerID,
		ID:       "llama3.2",
	})

	root := t.TempDir()
	manifest, _, err := LoadManifest(filepath.Join("..", "..", "..", "router", "contract", "managed-tools-v1.json"))
	require.NoError(t, err)
	limits := DefaultLimits()
	limits.SubagentCapacity = 1
	limits.SubagentPerWorkerCapacity = 1
	config := Config{
		SessionRoot:                  filepath.Join(root, "sessions"),
		AllowedWorkingDirectoryRoots: []string{root, t.TempDir(), os.TempDir()},
		Limits:                       limits,
	}
	mgr, err := NewManager(ManagerOptions{
		Store:    db,
		Manifest: manifest,
		Config:   config,
	})
	require.NoError(t, err)
	defer mgr.Close(ctx)
	registerParentOwner(mgr, parent)

	// 3. Spawn the child. The child inherits the parent's selected model.
	res, err := mgr.SpawnSubagent(ctx, parent, SubagentSpawnRequest{
		AgentID:     "subagent-keyless-e2e",
		Description: "keyless custom provider check",
		Prompt:      "run keyless custom provider check",
	})
	require.NoError(t, err)
	require.Contains(t, []string{"queued", "running"}, res.Status)

	childRecord, err := db.ManagedAgent(ctx, "subagent-keyless-e2e")
	require.NoError(t, err)
	require.Equal(t, "custom-"+providerID, childRecord.SelectedModel.Provider)
	require.Equal(t, "llama3.2", childRecord.SelectedModel.ID)

	// 4. Wiring gate: the production code path must inject a stream for a
	//    custom provider (pre-fix nil stream = the reported bug).
	model, stream, err := mgr.resolveSubagentModel(*childRecord)
	require.NoError(t, err)
	require.NotNil(t, model)
	require.NotNil(t, stream, "resolveSubagentModel must inject a stream for a keyless custom provider (default stream fails clientAPIKey)")
	require.Equal(t, "custom-"+providerID, model.Provider)
	require.Equal(t, "llama3.2", model.ID)
	require.Equal(t, "Bearer none", *model.Headers["Authorization"])

	// 5. The child must reach the mock server over the wire — never fail
	//    before the request at credential resolution.
	require.Eventually(t, func() bool {
		reqMu.Lock()
		defer reqMu.Unlock()
		return reqCount > 0
	}, 10*time.Second, 50*time.Millisecond, "child must reach the custom endpoint")

	require.Eventually(t, func() bool {
		rec, err := db.ManagedSubagent(ctx, parent, "subagent-keyless-e2e")
		if err != nil {
			return false
		}
		return rec.Status == "completed" || rec.Status == "failed" || rec.Status == "stopped"
	}, 10*time.Second, 50*time.Millisecond, "child must reach a terminal status")

	rec, err := db.ManagedSubagent(ctx, parent, "subagent-keyless-e2e")
	require.NoError(t, err)
	require.Equal(t, "completed", rec.Status, "child reached the mock endpoint and should complete (not fail)")

	reqMu.Lock()
	recordCount := reqCount
	recordAuth := append([]string(nil), authorizationHeaders...)
	reqMu.Unlock()
	require.Greater(t, recordCount, 0)
	for _, h := range recordAuth {
		require.Equal(t, "Bearer none", h, "keyless custom provider must send Bearer none, not a real credential")
	}
}
