# Pixiv Cleaner

Firefox extension that locally filters Pixiv artwork using a tag deny-list. It can use a local PixAI tagger for untagged work.

## Install

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` from this folder.

## AI tagger

The model is not included in this repository. Download it separately and start the service:

```bash
hf download pixai-labs/pixai-tagger-v0.9 --local-dir ai/model
bash ai/run.sh
```

The service is local only: `http://127.0.0.1:8766`.

On multi-GPU systems, create `ai/.env`:

```bash
PIXIV_CLEANER_CUDA_DEVICE=0
```
