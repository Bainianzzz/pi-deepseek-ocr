/**
 * DeepSeek OCR tool
 *
 * Thin wrapper around DeepSeek's OCR API
 * (https://api-docs.deepseek.com/zh-cn/guides/ocr):
 *
 *   POST https://api.deepseek.com/v1/tools/ocr
 *
 * Uploads one local file (PDF / Word / PowerPoint / image) as
 * multipart/form-data with a `purpose`, and returns the recognized text page
 * by page. Page text is passed through exactly as the API returns it.
 *
 * API key resolution, first match wins:
 *   1. DEEPSEEK_OCR_API_KEY
 *   2. DEEPSEEK_API_KEY
 *   3. apiKey of a provider in <agent-dir>/models.json whose baseUrl host ends with deepseek.com
 *
 * Endpoint is fixed to the official URL above.
 */

import { readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const API_URL = "https://api.deepseek.com/v1/tools/ocr";
// Local validation covers exactly the documented limits that can be checked
// before uploading: file size (100 MiB). The 1,000-page limit, the 120s upload
// window / 30s stall limit, and format checks are enforced by the server.
const MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB
const CLIENT_TIMEOUT_MS = 200_000; // server total-time limit is 180s; keep a small margin
const RETRYABLE = new Set([408, 429, 500, 503, 504]);
const PROGRESS_INTERVAL_MS = 5_000;

const PURPOSES = ["text_recognition", "rich_layout_recognition"] as const;
type Purpose = (typeof PURPOSES)[number];

const MIME_BY_EXT: Record<string, string> = {
	".pdf": "application/pdf",
	".doc": "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".ppt": "application/vnd.ms-powerpoint",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".tif": "image/tiff",
	".tiff": "image/tiff",
};

interface Config {
	apiKey: string;
}

interface OcrPage {
	index: number;
	text: string;
	finish_reason: string;
}

interface OcrUsage {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
}

interface OcrResponse {
	id?: string;
	object?: string;
	created?: number;
	purpose?: Purpose;
	page_count?: number;
	pages?: OcrPage[];
	usage?: OcrUsage;
	error?: { message?: string; type?: string | null; code?: string | null };
}

interface StoredPage {
	index: number;
	chars: number;
	finishReason: string;
}

interface OcrDetails {
	kind: "ocr";
	file: string;
	purpose: Purpose;
	pageCount: number;
	pages: StoredPage[];
	output?: string;
	usage?: OcrUsage;
	elapsedMs?: number;
	phase?: "running" | "done";
	error?: string;
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function readProviderConfig(): { apiKey?: string } {
	for (const dir of [agentDir(), join(process.cwd(), ".pi")]) {
		let raw: string;
		try {
			raw = readFileSync(join(dir, "models.json"), "utf8");
		} catch {
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			continue;
		}
		const providers = (parsed as { providers?: Record<string, unknown> }).providers;
		if (!providers || typeof providers !== "object") continue;

		for (const [id, value] of Object.entries(providers)) {
			const provider = value as { baseUrl?: unknown; apiKey?: unknown };
			const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl : "";
			let host = "";
			try {
				host = new URL(baseUrl).host;
			} catch {
				host = "";
			}
			const looksDeepSeek = host.endsWith("deepseek.com") || /deepseek/i.test(id);
			if (!looksDeepSeek) continue;

			const apiKey = typeof provider.apiKey === "string" ? provider.apiKey : undefined;
			return { apiKey };
		}
	}
	return {};
}

/** Resolved on every call so env / models.json changes apply without a reload. */
function resolveConfig(): Config {
	const fromModels = readProviderConfig();

	let apiKey = "";
	for (const name of ["DEEPSEEK_OCR_API_KEY", "DEEPSEEK_API_KEY"]) {
		const value = process.env[name]?.trim();
		if (!value) continue;
		apiKey = value;
		break;
	}
	if (!apiKey && fromModels.apiKey) apiKey = fromModels.apiKey;
	if (!apiKey) {
		throw new Error(
			"Missing DeepSeek API key. Set DEEPSEEK_OCR_API_KEY (or DEEPSEEK_API_KEY), or add a DeepSeek provider with apiKey to ~/.pi/agent/models.json.",
		);
	}

	return { apiKey };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		if (signal?.aborted) return reject(new Error("Aborted"));
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		function onAbort() {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function describeHttpError(status: number, body: string): string {
	// Prefer the server's own error.message; fall back to the raw body, then the status.
	try {
		const parsed = JSON.parse(body) as { error?: { message?: unknown; code?: unknown } };
		const message = typeof parsed.error?.message === "string" ? parsed.error.message.trim() : "";
		if (message) return `HTTP ${status}: ${message}`;
		const code = typeof parsed.error?.code === "string" ? parsed.error.code : "";
		if (code) return `HTTP ${status}: ${code}`;
	} catch {
		// Not JSON; fall through to the raw body.
	}
	const detail = body.trim().slice(0, 300);
	return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

function parseOcrBody(text: string): OcrResponse {
	let data: OcrResponse;
	try {
		data = JSON.parse(text) as OcrResponse;
	} catch {
		throw new Error(`Unexpected OCR response: ${text.trim().slice(0, 300) || "(empty body)"}`);
	}
	// A 200 status does not guarantee success: the body may carry an error object.
	if (data.error) {
		throw new Error(data.error.message ?? data.error.code ?? "unknown error");
	}
	if (!Array.isArray(data.pages)) {
		throw new Error("Unexpected OCR response: missing pages array.");
	}
	return data;
}

interface OcrRequestOptions {
	bytes: Uint8Array;
	filename: string;
	purpose: Purpose;
	apiKey: string;
	signal?: AbortSignal;
}

async function callOcr(options: OcrRequestOptions): Promise<OcrResponse> {
	const { bytes, filename, purpose, apiKey, signal } = options;
	const ext = extname(filename).toLowerCase();
	const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";

	const controller = new AbortController();
	const abort = () => controller.abort();
	signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);

	const maxAttempts = 3;
	let lastError: unknown;

	try {
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (signal?.aborted) throw new Error("Aborted");

			const form = new FormData();
			form.append("purpose", purpose);
			form.append("file", new Blob([bytes], { type: mime }), filename);

			let response: Response;
			try {
				response = await fetch(API_URL, {
					method: "POST",
					headers: { Authorization: `Bearer ${apiKey}` },
					body: form,
					signal: controller.signal,
				});
			} catch (error) {
				if (signal?.aborted) throw new Error("Aborted");
				if (controller.signal.aborted) {
					throw new Error(
						"OCR request timed out client-side. The server may still be recognizing the file; run the tool again only if you need a fresh result.",
					);
				}
				// Not retried: a dropped connection does not cancel a running job, so a
				// retry could bill the same pages twice.
				throw new Error(
					`OCR request failed before a response was received: ${error instanceof Error ? error.message : String(error)}. ` +
						"Not retried automatically to avoid double billing; run the tool again if you want to retry.",
				);
			}

			let text: string;
			try {
				text = await response.text();
			} catch (error) {
				if (signal?.aborted) throw new Error("Aborted");
				if (controller.signal.aborted) {
					throw new Error(
						"OCR request timed out while waiting for the result. The server aborts recognition at 180s; use a smaller file.",
					);
				}
				throw new Error(
					`Lost the connection while reading the OCR result: ${error instanceof Error ? error.message : String(error)}. ` +
						"The recognition may still have completed and been billed; inspect before retrying.",
				);
			}

			if (response.ok) return parseOcrBody(text);

			lastError = new Error(describeHttpError(response.status, text));
			if (RETRYABLE.has(response.status) && attempt < maxAttempts) {
				await sleep(1_000 * 2 ** (attempt - 1), signal);
				continue;
			}
			throw lastError;
		}
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}

	throw lastError instanceof Error ? lastError : new Error("DeepSeek OCR request failed");
}

function formatUsage(usage: OcrUsage | undefined): string | undefined {
	if (!usage) return undefined;
	const total = usage.total_tokens;
	if (typeof total !== "number") return undefined;
	return `${total.toLocaleString("en-US")} tokens`;
}

function formatElapsed(ms: number): string {
	return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/** Local pre-request checks, so failures never depend on a server response. */
async function loadFile(filePath: string) {
	let info;
	try {
		info = await stat(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new Error(`File not found: ${filePath}`);
		throw new Error(`Cannot access file (${code ?? "unknown error"}): ${filePath}`);
	}
	if (!info.isFile()) throw new Error(`Not a regular file: ${filePath}`);
	if (info.size > MAX_FILE_BYTES) {
		throw new Error(`File is ${(info.size / 1024 / 1024).toFixed(1)} MiB; the OCR API accepts at most 100 MiB.`);
	}
	try {
		return await readFile(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new Error(`Cannot read file (${code ?? "unknown error"}): ${filePath}`);
	}
}

export default function deepseekOcr(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ocr",
		label: "OCR",
		description:
			"Extract text from a local document or image with DeepSeek OCR and return it page by page. " +
			"Supports PDF, Word (DOC/DOCX), PowerPoint (PPT/PPTX), and images (PNG, JPEG, WebP, GIF, BMP, TIFF). " +
			"purpose=text_recognition (default) extracts text directly from image-free Word/PowerPoint and recognizes other files page by page; " +
			"purpose=rich_layout_recognition recognizes every page and keeps <ref>/<box> layout markers with 0-1000 normalized coordinates. " +
			"Page text is returned exactly as the API produces it, without post-processing; output saves that same text to a local file. " +
			"Files are limited to 100 MiB / 1,000 pages; recognition is billed per successful page and is not canceled by closing the connection.",
		promptSnippet: "OCR a local PDF, Word/PowerPoint document, or image into text via DeepSeek OCR (per-page output)",
		promptGuidelines: [
			"Use ocr when the user asks to read, extract, or transcribe text from a local PDF, Office document, or image.",
			"Use rich_layout_recognition only when layout or coordinates matter; text_recognition is the default for plain text.",
			"OCR works on local files only; download remote files first (for example with the fetch tool or curl).",
			"Use output to keep the full text on disk when the result is long or should be reused later.",
			"Very long documents can exceed the context window: OCR the pages the user needs (for example a single-page PDF) instead of the whole file.",
		],
		parameters: Type.Object({
			path: Type.String({
				description: "Local file path (absolute, or relative to the session cwd). PDF, DOC/DOCX, PPT/PPTX, or image.",
			}),
			purpose: Type.Optional(
				StringEnum(PURPOSES, {
					description:
						"text_recognition (default) or rich_layout_recognition (keeps layout markers and coordinates on every page)",
				}),
			),
			output: Type.Optional(
				Type.String({
					description:
						"Also save the returned text to this Markdown file (absolute, or relative to the session cwd).",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext) {
			const purpose: Purpose = (params.purpose as Purpose | undefined) ?? "text_recognition";
			const displayPath = params.path?.trim() ?? "";
			const filePath = resolve(ctx.cwd ?? process.cwd(), displayPath);
			const filename = basename(filePath);
			const started = Date.now();

			const baseDetails = (): OcrDetails => ({
				kind: "ocr",
				file: filePath,
				purpose,
				pageCount: 0,
				pages: [],
			});

			if (!displayPath) {
				return {
					content: [{ type: "text", text: "ocr requires a non-empty path" }],
					details: { ...baseDetails(), error: "empty path" },
					isError: true,
				};
			}

			const progress = setInterval(() => {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `OCR running on ${filename}… ${formatElapsed(Date.now() - started)}`,
						},
					],
					details: { ...baseDetails(), phase: "running", elapsedMs: Date.now() - started },
				});
			}, PROGRESS_INTERVAL_MS);

			try {
				const bytes = await loadFile(filePath);
				const { apiKey } = resolveConfig();
				const data = await callOcr({ bytes, filename, purpose, apiKey, signal });

				const pages = (data.pages ?? []).map((page, position) => ({
					index: typeof page.index === "number" ? page.index : position,
					text: typeof page.text === "string" ? page.text : "",
					finish_reason: typeof page.finish_reason === "string" ? page.finish_reason : "stop",
				}));

				const blocks = pages.map((page) => {
					const incomplete = page.finish_reason === "length" ? " [incomplete: output limit reached]" : "";
					return `## Page ${page.index + 1}${incomplete}\n\n${page.text}`;
				});

				const usage = formatUsage(data.usage);
				let text = `# ${filename}\nPurpose: ${purpose} · ${pages.length} page${pages.length === 1 ? "" : "s"}\n\n${blocks.join("\n\n")}`;
				if (usage) text += `\n\nUsage: ${usage} · ${formatElapsed(Date.now() - started)}`;

				let outputPath: string | undefined;
				if (params.output?.trim()) {
					const target = resolve(ctx.cwd ?? process.cwd(), params.output.trim());
					try {
						await mkdir(dirname(target), { recursive: true });
						await writeFile(target, `${text}\n`, "utf8");
						outputPath = target;
						text += `\n\nSaved to: ${outputPath}`;
					} catch (error) {
						// The OCR result is already paid for; keep it instead of failing the call.
						const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
						text += `\n\nCould not save to ${target} (${code}); the text above is the full result.`;
					}
				}

				const details: OcrDetails = {
					kind: "ocr",
					file: filePath,
					purpose,
					pageCount: pages.length,
					pages: pages.map((page) => ({
						index: page.index,
						chars: page.text.length,
						finishReason: page.finish_reason,
					})),
					output: outputPath,
					usage: data.usage,
					elapsedMs: Date.now() - started,
					phase: "done",
				};

				return { content: [{ type: "text", text }], details };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text", text: `OCR failed for ${filename}: ${message}` }],
					details: { ...baseDetails(), phase: "done", elapsedMs: Date.now() - started, error: message },
					isError: true,
				};
			} finally {
				clearInterval(progress);
			}
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			let line = theme.fg("toolTitle", theme.bold("ocr "));
			line += theme.fg("accent", basename(args.path ?? "") || "(no path)");
			if (args.purpose === "rich_layout_recognition") line += theme.fg("dim", " · layout");
			if (args.output) line += theme.fg("dim", ` → ${args.output}`);
			text.setText(line);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details as OcrDetails | undefined;

			if (isPartial) {
				text.setText(
					theme.fg("warning", `… OCR ${basename(details?.file ?? "")} ${formatElapsed(details?.elapsedMs ?? 0)}`),
				);
				return text;
			}

			if (details?.error) {
				text.setText(theme.fg("error", `✗ ${details.error}`));
				return text;
			}

			const pages = details?.pages ?? [];
			const chars = pages.reduce((sum, page) => sum + page.chars, 0);
			const incomplete = pages.filter((page) => page.finishReason === "length").length;

			let line = theme.fg("success", `✓ ${details?.pageCount ?? 0} page${details?.pageCount === 1 ? "" : "s"}`);
			line += theme.fg("dim", ` · ${chars.toLocaleString("en-US")} chars`);
			if (incomplete > 0) line += theme.fg("warning", ` · ${incomplete} incomplete`);
			if (details?.elapsedMs) line += theme.fg("dim", ` · ${formatElapsed(details.elapsedMs)}`);
			if (details?.output) line += `\n  ${theme.fg("muted", `saved → ${details.output}`)}`;

			if (expanded) {
				for (const page of pages) {
					const flag = page.finishReason === "length" ? theme.fg("warning", " length") : "";
					line += `\n  ${theme.fg("accent", `page ${page.index + 1}`)} ${theme.fg("dim", `${page.chars} chars`)}${flag}`;
				}
				if (!pages.length) line += `\n  ${theme.fg("dim", details?.file ?? "")}`;
			}

			text.setText(line);
			return text;
		},
	});
}
