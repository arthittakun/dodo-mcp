# DODO MCP 1.12.0 — Google Cloud Vertex AI

In **Local Config → Providers & Profiles**, choose **Google Cloud Vertex AI** in AI Providers or Creative Media. One connection can serve both Agent Profiles and global image tools. Agents can send text and image inputs and use tools with a compatible Gemini model.

- **Express API Key** uses Google's Express endpoint. Enter the key or reference an existing server environment variable.
- **Service Account JSON** accepts a Google service account key file up to 32 KiB. DODO reads the project ID and defaults to `global`. Select a supported region or multi-region if needed. DODO obtains short-lived OAuth access tokens and renews them on demand.

Use the owner-only Local Config form for the upload. DODO stores the signing credentials in the selected local credential store. Persistent Env stores recoverable text in a private file on the DODO host. Session keeps credentials in memory for the current process. macOS Keychain is also available on Mac.

The connection check counts tokens on a short test prompt. Model suggestions come from the built-in catalog. Actual access depends on the account, model and location. In Creative Media, Auto prefers `gemini-3.1-flash-image` when the caller leaves the choice to DODO. Set `quality=auto` for `image_generate` and `image_edit`. For masks, transparent output, background removal or video, select a provider that supports the requested operation.

## Upgrade

Stop DODO and install the release using the same OS account and configuration directory.

```sh
dodo kill
npm install -g dodo-mcp@1.12.0
dodo --version
dodo
```

See [Vertex AI setup](AI_PROVIDERS.md#google-cloud-vertex-ai) and [Creative Media](CREATIVE_MEDIA.md).
