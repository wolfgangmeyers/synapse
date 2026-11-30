package store

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestCustomProviders_CRUD(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test_custom_providers.db")
	s, err := Open(ctx, path, Options{})
	require.NoError(t, err)
	defer s.Close()

	// 1. Initial list should be empty
	providers, err := s.ListCustomProviders(ctx)
	require.NoError(t, err)
	require.Empty(t, providers)

	// 2. Create custom provider
	apiKey := "enc-secret-key-123"
	p := CustomProviderRecord{
		ID:               "local-ollama",
		Label:            "Local Ollama",
		BaseURL:          "http://127.0.0.1:11434/v1",
		Protocol:         "openai-compatible",
		APIKeyCiphertext: &apiKey,
		Enabled:          true,
	}
	models := []CustomProviderModelRecord{
		{
			ID:            "qwen2.5-coder:7b",
			DisplayName:   "Qwen 2.5 Coder 7B",
			ContextWindow: 32768,
			MaxTokens:     4096,
			SupportsTools: true,
		},
		{
			ID:            "llama3.2:latest",
			DisplayName:   "Llama 3.2 Latest",
			ContextWindow: 131072,
			MaxTokens:     8192,
			SupportsTools: false,
		},
	}

	err = s.CreateCustomProvider(ctx, p, models)
	require.NoError(t, err)

	// 3. Get custom provider
	got, err := s.GetCustomProvider(ctx, "local-ollama")
	require.NoError(t, err)
	require.Equal(t, "local-ollama", got.Provider.ID)
	require.Equal(t, "Local Ollama", got.Provider.Label)
	require.Equal(t, "http://127.0.0.1:11434/v1", got.Provider.BaseURL)
	require.Equal(t, "openai-compatible", got.Provider.Protocol)
	require.True(t, got.Provider.Enabled)
	require.NotNil(t, got.Provider.APIKeyCiphertext)
	require.Equal(t, apiKey, *got.Provider.APIKeyCiphertext)
	require.Len(t, got.Models, 2)
	require.Equal(t, "llama3.2:latest", got.Models[0].ID) // Ordered by id ASC
	require.False(t, got.Models[0].SupportsTools)
	require.Equal(t, "qwen2.5-coder:7b", got.Models[1].ID)
	require.True(t, got.Models[1].SupportsTools)

	// 4. List active custom models
	activeModels, err := s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Len(t, activeModels, 2)
	require.Equal(t, "local-ollama", activeModels[0].ProviderID)

	// 5. Update custom provider (disable, change label, replace models)
	p.Label = "Renamed Ollama"
	p.Enabled = false
	newModels := []CustomProviderModelRecord{
		{
			ID:            "deepseek-r1:14b",
			DisplayName:   "DeepSeek R1 14B",
			ContextWindow: 65536,
			MaxTokens:     8192,
			SupportsTools: true,
		},
	}
	err = s.UpdateCustomProvider(ctx, p, newModels)
	require.NoError(t, err)

	updated, err := s.GetCustomProvider(ctx, "local-ollama")
	require.NoError(t, err)
	require.Equal(t, "Renamed Ollama", updated.Provider.Label)
	require.False(t, updated.Provider.Enabled)
	require.Len(t, updated.Models, 1)
	require.Equal(t, "deepseek-r1:14b", updated.Models[0].ID)

	// Since provider is disabled, ListActiveCustomModels should now return empty
	activeModels, err = s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Empty(t, activeModels)

	// Re-enable provider
	p.Enabled = true
	err = s.UpdateCustomProvider(ctx, p, newModels)
	require.NoError(t, err)

	activeModels, err = s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Len(t, activeModels, 1)
	require.Equal(t, "deepseek-r1:14b", activeModels[0].ID)

	// 6. Delete custom provider cascades to models
	err = s.DeleteCustomProvider(ctx, "local-ollama")
	require.NoError(t, err)

	_, err = s.GetCustomProvider(ctx, "local-ollama")
	require.ErrorIs(t, err, ErrCustomProviderNotFound)

	activeModels, err = s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Empty(t, activeModels)

	// Verify child table is clean via foreign key cascade
	var childCount int
	err = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM custom_provider_models WHERE provider_id = ?`, "local-ollama").Scan(&childCount)
	require.NoError(t, err)
	require.Equal(t, 0, childCount)
}

func TestCustomProviders_ValidationAndErrors(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test_custom_providers_val.db")
	s, err := Open(ctx, path, Options{})
	require.NoError(t, err)
	defer s.Close()

	// Empty ID
	err = s.CreateCustomProvider(ctx, CustomProviderRecord{Label: "Test", BaseURL: "http://localhost"}, nil)
	require.Error(t, err)

	// Empty Label
	err = s.CreateCustomProvider(ctx, CustomProviderRecord{ID: "test", BaseURL: "http://localhost"}, nil)
	require.Error(t, err)

	// Empty BaseURL
	err = s.CreateCustomProvider(ctx, CustomProviderRecord{ID: "test", Label: "Test"}, nil)
	require.Error(t, err)

	// Get non-existent
	_, err = s.GetCustomProvider(ctx, "non-existent")
	require.ErrorIs(t, err, ErrCustomProviderNotFound)

	// Update non-existent
	err = s.UpdateCustomProvider(ctx, CustomProviderRecord{ID: "non-existent", Label: "X", BaseURL: "http://localhost"}, nil)
	require.ErrorIs(t, err, ErrCustomProviderNotFound)

	// Delete non-existent
	err = s.DeleteCustomProvider(ctx, "non-existent")
	require.ErrorIs(t, err, ErrCustomProviderNotFound)
}

func TestCustomProviders_SubagentAdmission(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test_custom_providers_subagent.db")
	s, err := Open(ctx, path, Options{})
	require.NoError(t, err)
	defer s.Close()

	// Provider "custom-ollama" should initially not be admitted
	admitted, err := s.isAdmittedSubagentProviderTx(ctx, "custom-ollama")
	require.NoError(t, err)
	require.False(t, admitted)

	// Insert "ollama" into custom_providers
	err = s.CreateCustomProvider(ctx, CustomProviderRecord{
		ID:      "ollama",
		Label:   "Ollama",
		BaseURL: "http://127.0.0.1:11434/v1",
	}, []CustomProviderModelRecord{
		{ID: "qwen2.5:7b", DisplayName: "Qwen"},
	})
	require.NoError(t, err)

	// Now "custom-ollama" must be admitted
	admitted, err = s.isAdmittedSubagentProviderTx(ctx, "custom-ollama")
	require.NoError(t, err)
	require.True(t, admitted)

	// Built-in providers still admitted
	admitted, err = s.isAdmittedSubagentProviderTx(ctx, "google-vertex")
	require.NoError(t, err)
	require.True(t, admitted)

	// Unrelated custom provider not admitted
	admitted, err = s.isAdmittedSubagentProviderTx(ctx, "custom-unknown")
	require.NoError(t, err)
	require.False(t, admitted)

	// Delete provider, admission should be revoked
	err = s.DeleteCustomProvider(ctx, "ollama")
	require.NoError(t, err)

	admitted, err = s.isAdmittedSubagentProviderTx(ctx, "custom-ollama")
	require.NoError(t, err)
	require.False(t, admitted)
}

func TestCustomProviderSubagentAdmission(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test_custom_provider_subagent_admission.db")
	s, err := Open(ctx, path, Options{})
	require.NoError(t, err)
	defer s.Close()

	err = s.CreateCustomProvider(ctx, CustomProviderRecord{
		ID:      "mock-ollama",
		Label:   "Mock Ollama",
		BaseURL: "http://127.0.0.1:11434/v1",
	}, nil)
	require.NoError(t, err)

	admitted, err := s.isAdmittedSubagentProviderTx(ctx, "custom-mock-ollama")
	require.NoError(t, err)
	require.True(t, admitted)

	admitted, err = s.isAdmittedSubagentProviderTx(ctx, "custom-nonexistent")
	require.NoError(t, err)
	require.False(t, admitted)
}

func TestCustomProviders_SupportsImages(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test_custom_providers_supports_images.db")
	s, err := Open(ctx, path, Options{})
	require.NoError(t, err)
	defer s.Close()

	p := CustomProviderRecord{
		ID:       "image-ollama",
		Label:    "Image Ollama",
		BaseURL:  "http://127.0.0.1:11434/v1",
		Protocol: "openai-compatible",
		Enabled:  true,
	}
	models := []CustomProviderModelRecord{
		{
			ID:             "vision-model",
			DisplayName:    "Vision Model",
			ContextWindow:  131072,
			MaxTokens:      8192,
			SupportsTools:  true,
			SupportsImages: true,
		},
		{
			ID:            "text-model",
			DisplayName:   "Text Model",
			ContextWindow: 131072,
			MaxTokens:     8192,
			SupportsTools: true,
		},
	}
	err = s.CreateCustomProvider(ctx, p, models)
	require.NoError(t, err)

	// Round-trip via GetCustomProvider
	got, err := s.GetCustomProvider(ctx, "image-ollama")
	require.NoError(t, err)
	require.Len(t, got.Models, 2)
	byID := map[string]CustomProviderModelRecord{}
	for _, m := range got.Models {
		byID[m.ID] = m
	}
	require.True(t, byID["vision-model"].SupportsImages)
	require.False(t, byID["text-model"].SupportsImages)

	// ListCustomProviders reads it back
	providers, err := s.ListCustomProviders(ctx)
	require.NoError(t, err)
	require.Len(t, providers, 1)
	listedByID := map[string]CustomProviderModelRecord{}
	for _, m := range providers[0].Models {
		listedByID[m.ID] = m
	}
	require.True(t, listedByID["vision-model"].SupportsImages)
	require.False(t, listedByID["text-model"].SupportsImages)

	// ListActiveCustomModels reads it back
	active, err := s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Len(t, active, 2)
	activeByID := map[string]CustomProviderModelRecord{}
	for _, m := range active {
		activeByID[m.ID] = m
	}
	require.True(t, activeByID["vision-model"].SupportsImages)
	require.False(t, activeByID["text-model"].SupportsImages)

	// Update toggles it
	models[0].SupportsImages = false
	models[1].SupportsImages = true
	err = s.UpdateCustomProvider(ctx, p, models)
	require.NoError(t, err)

	updated, err := s.GetCustomProvider(ctx, "image-ollama")
	require.NoError(t, err)
	updatedByID := map[string]CustomProviderModelRecord{}
	for _, m := range updated.Models {
		updatedByID[m.ID] = m
	}
	require.False(t, updatedByID["vision-model"].SupportsImages)
	require.True(t, updatedByID["text-model"].SupportsImages)

	active, err = s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Len(t, active, 2)
	activeByID = map[string]CustomProviderModelRecord{}
	for _, m := range active {
		activeByID[m.ID] = m
	}
	require.False(t, activeByID["vision-model"].SupportsImages)
	require.True(t, activeByID["text-model"].SupportsImages)
}

func TestCustomProviders_SupportsImagesMigrationFromPreExistingDb(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test_custom_providers_pre138.db")
	migrations := DefaultMigrations()
	// Open only the migrations that existed before migration 138, reproducing the
	// schema a record written before the supports_images column existed would have.
	old, err := Open(ctx, path, Options{Migrations: migrations[:migrationIndex(t, migrations, "138_custom_provider_models_supports_images")]})
	require.NoError(t, err)
	now := time.Now().UTC()
	created := formatTimestamp(now)
	// Insert pre-138 records via raw SQL: the store's own create/update paths write
	// supports_images, which the pre-138 schema does not have.
	_, err = old.db.ExecContext(ctx, `INSERT INTO custom_providers (id, label, base_url, protocol, enabled, created_at, updated_at) VALUES ('pre138-ollama', 'Pre-138 Ollama', 'http://127.0.0.1:11434/v1', 'openai-compatible', 1, ?, ?)`, created, created)
	require.NoError(t, err)
	_, err = old.db.ExecContext(ctx, `INSERT INTO custom_provider_models (id, provider_id, display_name, context_window, max_tokens, supports_tools, created_at, updated_at) VALUES ('legacy-vision', 'pre138-ollama', 'Legacy Vision', 131072, 8192, 1, ?, ?)`, created, created)
	require.NoError(t, err)
	require.NoError(t, old.Close())

	// Re-open with the full migration list; the pre-existing record must read back
	// with the supports_images flag off (default 0), never silently flipped on.
	s, err := Open(ctx, path, Options{})
	require.NoError(t, err)
	defer s.Close()
	got, err := s.GetCustomProvider(ctx, "pre138-ollama")
	require.NoError(t, err)
	require.Len(t, got.Models, 1)
	require.True(t, got.Models[0].SupportsTools)
	require.False(t, got.Models[0].SupportsImages)
	// ListActiveCustomModels must return the same default-off record.
	active, err := s.ListActiveCustomModels(ctx)
	require.NoError(t, err)
	require.Len(t, active, 1)
	require.False(t, active[0].SupportsImages)
}
