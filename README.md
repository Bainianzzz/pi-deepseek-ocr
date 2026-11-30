# pi-deepseek-ocr

[![npm version](https://img.shields.io/npm/v/@bainianzzz/pi-deepseek-ocr)](https://www.npmjs.com/package/@bainianzzz/pi-deepseek-ocr) [![npm downloads](https://img.shields.io/npm/dm/@bainianzzz/pi-deepseek-ocr)](https://www.npmjs.com/package/@bainianzzz/pi-deepseek-ocr)

**English** | [中文](./README.zh.md)

A [Pi](https://pi.dev) extension that adds an `ocr` tool backed by the [DeepSeek OCR API](https://api-docs.deepseek.com/guides/ocr). It reads local PDF, Word, PowerPoint, or image files and returns the recognized text page by page.

## Install

```bash
pi install git:github.com/Bainianzzz/pi-deepseek-ocr
```

Restart Pi, or run `/reload`, after installing.

## Configuration

The API key is resolved on every call, first match wins:

1. `DEEPSEEK_OCR_API_KEY`
2. `DEEPSEEK_API_KEY` (nothing extra needed if a DeepSeek provider is already configured)
3. `apiKey` of a provider in `models.json` whose `baseUrl` host ends with `deepseek.com`

`models.json` is read from `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`) and from `./.pi/models.json`.

The endpoint is fixed to the official URL and is not configurable:

```
POST https://api.deepseek.com/v1/tools/ocr
```

## Usage

| Parameter | Required | Description |
|---|---|---|
| `path` | yes | Local file path, absolute or relative to the session cwd. Supports PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF |
| `purpose` | no | `text_recognition` (default): extracts text directly from image-free Word/PowerPoint, recognizes other files page by page; `rich_layout_recognition`: recognizes every page and keeps layout markers |
| `output` | no | Also save the returned text to a local Markdown file (parent directories are created) |

Just describe the task in the conversation:

- "Turn `report.pdf` into text"
- "OCR `scan.png` and save the result to `notes/scan.md`"
- "Recognize `slides.pptx` with layout information"

## Output format

```markdown
# report.pdf
Purpose: text_recognition · 2 pages

## Page 1

<page text, passed through verbatim>

## Page 2

<...>

Usage: 1,948 tokens · 3.2s
```

- Page text is **not post-processed**; it matches the API's `pages[].text` exactly.
- `rich_layout_recognition` output keeps `<｜ref｜>`, `<｜box｜>` markers and `[[x1, y1, x2, y2]]` coordinates (origin top-left, normalized to 0–1000 by page width/height).
- When a page's `finish_reason` is `length`, its heading is annotated with `[incomplete: output limit reached]`.
- With `output`, the same text is written to that file and a `Saved to: <absolute path>` line is appended.

## Limits and errors

| Limit | Value | Enforced by |
|---|---|---|
| File size | 100 MiB | Checked locally before upload |
| Pages | 1,000 | Server; returns 400 when exceeded |
| Upload | complete within 120s, no stall longer than 30s | Server; returns 408 |
| Total time | 180s (upload + recognition + response) | Server; client timeout is 200s |
| Concurrency | 15 simultaneous jobs per account | Server; returns 429 |

Upload-phase failures come back as HTTP status codes; the server's `error.message` is surfaced verbatim (falling back to the raw body):

| Status | Reason |
|---|---|
| 400 | Invalid form / `purpose`, unprocessable file, or more than 1,000 pages |
| 402 | Insufficient balance |
| 408 | Upload too slow |
| 413 | File too large |
| 429 | Too many concurrent jobs |
| 500 / 503 / 504 | Upload or submission failed / service busy / timeout |

Once recognition starts the status is already 200; a failure then arrives as `{"error": {...}}` in the body, which the extension also detects and reports.

## Behavior

- Retries `408 / 429 / 500 / 503 / 504` with exponential backoff, up to 3 attempts (these all happen before recognition starts, so no double billing).
- Network drops and client timeouts are **never retried**: closing the connection does not cancel recognition, so a retry could bill the same pages twice. The error message says so.
- Supports tool-level cancellation (abort). The server keeps recognizing after a cancellation, and completed pages are still billed.
- Billing is per successfully recognized page: 1.5 CNY per 1,000 pages; failures and timeouts are not billed.
- The API key is re-read on every call, so env or `models.json` changes apply without a restart.

## Development

```bash
npm install
npm run typecheck
```

## Layout

```
pi-ds-ocr/
├── extensions/
│   └── deepseek-ocr.ts   # tool implementation
├── package.json          # Pi package metadata + typecheck script
├── tsconfig.json
└── README.md / README.zh.md
```

## License

MIT
