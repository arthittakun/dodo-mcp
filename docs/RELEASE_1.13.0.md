# DODO MCP 1.13.0 — Vertex AI model discovery and image resolution

In **Local Config → Providers & Profiles → Creative Media**, select a Vertex AI connection. With **Service Account JSON**, DODO loads Gemini image models from Google Model Garden. The source is `vertex` for a live listing or `catalog` if Google denies listing access with HTTP 403 or returns no eligible image models. If a later page returns HTTP 4xx or 5xx, DODO keeps usable image models from earlier pages and marks the list `truncated`. HTTP 401 always reports an authentication error. **Express API Key** uses the built-in [Express model list](https://docs.cloud.google.com/gemini/platform/models/start/express-mode#models).

## Choosing a model and resolution

1. For [Nano Banana 3](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-nano-banana-3), set the service account location to `global`. Choose `gemini-nano-banana-3` or leave the model on **Auto**. DODO prefers this model when available there. Upgrading preserves an explicitly saved model ID.
2. Choose a default resolution and save Creative Media. Start at `1K` for drafts. `2K` and `4K` depend on the model. `8K` requires Nano Banana 3 with a service account in `global`.
3. For one request, pass `imageSize` to `image_generate` or `image_edit`. For example, `imageSize: "2K"` with `size: "1536x1024"` requests a 2K landscape image at 3:2. Omitting `imageSize` uses the saved resolution. Keep `quality` on `auto`.

The model list and the `countTokens` connection check do not generate images. Access, quota and billing depend on the selected account, location and model. DODO submits each paid job once. Use `creative_job` with the original job ID to check progress.

## Working with large files

DODO saves 1K and 2K results as PNG (up to 16 MiB). For 4K and 8K it uses `streamGenerateContent` and saves full-resolution opaque JPEG files (up to 64 MiB and 72 megapixels). Check `resource.mimeType` before saving. For JPEG, use `.jpg` or `.jpeg` with `media_save`. If the file exceeds the workspace write budget, use `download_link_create` or `resource_read_range` to retrieve the full image.

[High-resolution requests](https://docs.cloud.google.com/gemini/platform/models/capabilities/gemini-image-generation-limitations) can take several minutes and may time out or exceed the local file budget. Reference images for edits still have a combined 16 MiB limit after PNG conversion. Use a smaller reference and request the higher resolution on the final edit.

## Transparent PNGs

Use `gemini-nano-banana-3` with a service account in `global`. Pass `background: "transparent"` and `imageSize: "1K"` or `"2K"` to `image_generate` or `image_edit`. Reference edits accept `images` without a mask. DODO's Vertex AI integration does not support masked edits or the separate `image_remove_background` operation.

To make a GIF, request one square 2K transparent PNG with a 4×4 grid of poses. Check the layout, then pass the PNG resource to `animation_sprite` with `poses: 16`. See the [step-by-step example](CREATIVE_MEDIA.md#sprite-sheet).

## Live validation

A live `image_generate` request with a Vertex AI service account in `global` and Auto selected `gemini-nano-banana-3` and produced an 8192×8192 JPEG. A separate `image_edit` request produced a 2048×2048 transparent PNG with 16 poses. After lossless PNG compression, DODO’s `animation_sprite` assembled a 444×345 GIF that loops every 1.4 seconds. The image API generated the poses and the local Gift engine encoded the GIF. Automated tests also cover generation and reference edits at all four tiers using simulated provider responses.

## Upgrade

Use the same OS account and configuration directory as your existing installation.

```sh
dodo kill
npm install -g dodo-mcp@1.13.0
dodo --version
dodo
```

Reconnect or refresh your MCP client to load the updated tool schemas. See [Vertex AI setup](AI_PROVIDERS.md#google-cloud-vertex-ai) and [model limits and request examples](CREATIVE_MEDIA.md#vertex-ai).
