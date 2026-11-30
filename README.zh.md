# pi-deepseek-ocr

[![npm version](https://img.shields.io/npm/v/@bainianzzz/pi-deepseek-ocr)](https://www.npmjs.com/package/@bainianzzz/pi-deepseek-ocr) [![npm downloads](https://img.shields.io/npm/dm/@bainianzzz/pi-deepseek-ocr)](https://www.npmjs.com/package/@bainianzzz/pi-deepseek-ocr)

[English](./README.md) | **中文**

一个 [Pi](https://pi.dev) 扩展，基于 [DeepSeek OCR API](https://api-docs.deepseek.com/zh-cn/guides/ocr) 提供 `ocr` 工具：读取本地 PDF、Word、PowerPoint 文档或图片，按页返回识别出的文字。

## 安装

```bash
pi install git:github.com/Bainianzzz/pi-deepseek-ocr
```

安装后重启 Pi，或执行 `/reload`。

## 配置

API Key 在每次调用时解析，优先级从高到低：

1. `DEEPSEEK_OCR_API_KEY`
2. `DEEPSEEK_API_KEY`（已配好 DeepSeek 模型 provider 时无需额外配置）
3. `models.json` 中任意 `baseUrl` 域名以 `deepseek.com` 结尾的 provider 的 `apiKey`

`models.json` 会从 `$PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）和当前目录下的 `.pi/models.json` 读取。

请求地址固定为官方 Endpoint，不可配置：

```
POST https://api.deepseek.com/v1/tools/ocr
```

## 使用

| 参数 | 必填 | 说明 |
|---|---|---|
| `path` | 是 | 本地文件路径，绝对路径或相对当前会话 cwd。支持 PDF、DOC/DOCX、PPT/PPTX、PNG、JPEG、WebP、GIF、BMP、TIFF |
| `purpose` | 否 | `text_recognition`（默认）：不含图片的 Word/PPT 直接提取文字，其他文件逐页识别；`rich_layout_recognition`：所有文件逐页识别并保留版面标记 |
| `output` | 否 | 把返回的文本另存为本地 Markdown 文件（自动创建父目录） |

对话中直接描述需求即可，例如：

- “把 `report.pdf` 转成文字”
- “用 OCR 读一下 `scan.png`，结果保存到 `notes/scan.md`”
- “识别 `slides.pptx`，要保留版面信息”

## 输出格式

```markdown
# report.pdf
Purpose: text_recognition · 2 pages

## Page 1

<该页识别结果，逐字原样输出>

## Page 2

<...>

Usage: 1,948 tokens · 3.2s
```

- 页面文本**不做任何后处理**，与接口返回的 `pages[].text` 完全一致。
- `rich_layout_recognition` 的输出会保留 `<｜ref｜>`、`<｜box｜>` 标记和 `[[x1, y1, x2, y2]]` 坐标（原点左上角，按页面宽高归一化到 0–1000）。
- 某页 `finish_reason` 为 `length` 时，页标题会标注 `[incomplete: output limit reached]`，表示该页文本不完整。
- 指定 `output` 时，同一份文本会写入该文件，并在结果末尾追加 `Saved to: <绝对路径>`。

## 限制与错误

| 限制 | 取值 | 校验方 |
|---|---|---|
| 文件大小 | 100 MiB | 插件本地预检，超限直接报错 |
| 页数 | 1,000 页 | 服务端，超限返回 400 |
| 上传 | 120 秒内完成，停顿不超过 30 秒 | 服务端，返回 408 |
| 总时长 | 180 秒（上传 + 识别 + 返回） | 服务端；客户端超时 200 秒 |
| 并发识别 | 每账号同时 15 个 | 服务端，返回 429 |

上传阶段的错误以 HTTP 状态码返回，插件原样透出服务端的 `error.message`（没有该字段时回退到原始响应体）：

| 状态码 | 原因 |
|---|---|
| 400 | 表单 / `purpose` 不合法，文件无法处理，或超过 1,000 页 |
| 402 | 余额不足 |
| 408 | 上传过慢 |
| 413 | 文件过大 |
| 429 | 并发识别数超限 |
| 500 / 503 / 504 | 上传或提交失败 / 服务繁忙 / 超时 |

识别开始后状态码已经是 200，失败时响应体会是 `{"error": {...}}`，插件同样会识别并报错。

## 行为说明

- 对 `408 / 429 / 500 / 503 / 504` 自动重试，指数退避，最多 3 次（这些失败都发生在识别开始之前，不会重复计费）。
- 网络中断或客户端超时**不自动重试**：断开连接不会取消服务端识别，重试可能导致同一批页面被计费两次，错误信息中会提示。
- 支持工具级取消（abort）。取消后服务端仍会继续识别，完成的页照常计费。
- 识别按成功页数计费，1.5 元 / 1,000 页；失败或超时不计费。
- 每次调用都会重新读取 API Key，修改环境变量或 `models.json` 后无需重启。

## 开发

```bash
npm install
npm run typecheck
```

## 目录结构

```
pi-ds-ocr/
├── extensions/
│   └── deepseek-ocr.ts   # 工具实现
├── package.json          # Pi 包元数据 + typecheck 脚本
├── tsconfig.json
└── README.md / README.zh.md
```

## License

MIT
