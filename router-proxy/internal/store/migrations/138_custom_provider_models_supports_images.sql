-- 138_custom_provider_models_supports_images.sql: Track per-model image input support in custom_provider_models.
ALTER TABLE custom_provider_models ADD COLUMN supports_images INTEGER NOT NULL DEFAULT 0 CHECK (supports_images IN (0, 1));
