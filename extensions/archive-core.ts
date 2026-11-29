/**
 * Pure archive assembly for `/archive`.
 *
 * No omp/host imports: everything is read from the session file and its
 * artifact directory on disk, so the layout can be unit-tested directly against
 * a real session. The extension glue in `archive.ts` supplies live job state and
 * the optional standalone HTML viewer.
 *
 * On-disk session layout (see `session/sub-sessions.ts`):
 *   <sessions>/<encoded-cwd>/<timestamp>_<id>.jsonl        main transcript
 *   <sessions>/<encoded-cwd>/<timestamp>_<id>/             artifact dir
 *     <AgentId>.jsonl                                      a subagent transcript (recursive)
 *     <AgentId>/<Child>.jsonl                              a nested subagent transcript
 *     <toolcall>.bash.log | .read.log | .eval.log          full (untruncated) tool/job output
 *     <AgentId>.jsonl.tombstone                            the agent was explicitly killed
 *
 * Images the user attaches (or a tool reads) are stored in the transcript as
 * `blob:sha256:<hex>` references; the bytes live in the agent-wide blob store at
 * `<agentDir>/blobs/<hex>`. The archive resolves those references and copies the
 * bytes into `attachments/`, so a transcript is not left pointing at a cache
 * outside the repository.
 */
import type { Dirent } from "node:fs";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createZip, type ZipEntry } from "./zip";

const JSONL_SUFFIX = ".jsonl";

/** One persisted subagent transcript discovered under the artifact directory. */
export interface SubagentEntry {
	/** Slash-joined agent path relative to the main session, e.g. `Scout/Helper`. */
	key: string;
	/** Path inside the archive. */
	file: string;
	entries: number;
	bytes: number;
	/** An `<AgentId>.jsonl.tombstone` sidecar sits next to the transcript. */
	aborted: boolean;
}

/** A background/async job completion recorded in a transcript's `async-result` entry. */
export interface CompletedJob {
	/** `main`, or the slash-joined agent path that owns the job. */
	agent: string;
	/** Durable entry id the completion was recorded on. */
	entryId?: string;
	at?: string;
	/** Short job label, e.g. the background bash/task name. */
	label: string;
	status?: string;
	jobId?: string;
	/** Agent definition the job ran as (e.g. `scout`), when it was a subagent job. */
	jobAgent?: string;
	duration?: string;
	lines?: string;
	size?: string;
	/** Handle for the full output (`agent://<id>` / `artifact://<id>`), when present. */
	fullOutput?: string;
}

const ASYNC_RESULT_MARKER = '"customType":"async-result"';

/** One `blob:sha256:` reference found in a transcript, in first-seen order. */
interface BlobReference {
	sha256: string;
	agent: string;
	mimeType?: string;
	/** Sibling text the UI showed for an attached image, e.g. `[Image #2, 800x600]`. */
	label?: string;
	/** Origin path a tool recorded for the image, when it recorded one. */
	source?: string;
	entryId?: string;
	timestamp?: string;
	role?: string;
	tool?: string;
}

/** A blob resolved from the store and written to `attachments/`. */
export interface AttachmentEntry {
	index: number;
	/** Path inside the archive, e.g. `attachments/photo-01-edfefa3f.jpg`. */
	file: string;
	sha256: string;
	mimeType: string;
	bytes: number;
	/** `main`, or the slash-joined agent path whose transcript referenced it. */
	agent: string;
	entryId?: string;
	timestamp?: string;
	role?: string;
	tool?: string;
	label?: string;
	source?: string;
}

const BLOB_REF = /blob:sha256:([0-9a-f]{64})/g;

const MIME_EXT: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/avif": "avif",
	"image/bmp": "bmp",
	"image/tiff": "tiff",
	"image/svg+xml": "svg",
	"application/pdf": "pdf",
	"application/zip": "zip",
	"application/json": "json",
	"text/plain": "txt",
	"text/markdown": "md",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"audio/ogg": "ogg",
};

/** Magic-byte MIME detection; the blob store keeps no type metadata of its own. */
function sniffMime(bytes: Uint8Array): string | undefined {
	const at = (...sig: number[]) => sig.every((value, i) => bytes[i] === value);
	if (at(0xff, 0xd8, 0xff)) return "image/jpeg";
	if (at(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (at(0x47, 0x49, 0x46, 0x38)) return "image/gif";
	if (at(0x25, 0x50, 0x44, 0x46)) return "application/pdf";
	if (at(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
	if (at(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return "audio/wav";
	if (at(0x4f, 0x67, 0x67, 0x53)) return "audio/ogg";
	if (at(0x1a, 0x45, 0xdf, 0xa3)) return "video/webm";
	if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "video/mp4";
	if (at(0x50, 0x4b, 0x03, 0x04)) return "application/zip";
	const head = new TextDecoder().decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
	if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
	return undefined;
}

/** Find the agent-wide blob store next to the session store, then at the default omp home. */
async function locateBlobDir(sessionFile: string): Promise<string | undefined> {
	const candidates = [
		process.env.OMP_BLOB_DIR,
		path.resolve(path.dirname(sessionFile), "..", "..", "blobs"),
		path.join(os.homedir(), ".omp", "agent", "blobs"),
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			if ((await fs.stat(candidate)).isDirectory()) return candidate;
		} catch {
			// Try the next candidate.
		}
	}
	return undefined;
}

/** Read a blob by hash; fall back to the store's `<hash>.<ext>` sidecar. */
async function readBlob(blobDir: string | undefined, sha256: string, mimeType?: string): Promise<Uint8Array | undefined> {
	if (!blobDir) return undefined;
	const candidates = [path.join(blobDir, sha256)];
	const knownExt = mimeType ? MIME_EXT[mimeType] : undefined;
	if (knownExt) candidates.push(path.join(blobDir, `${sha256}.${knownExt}`));
	for (const candidate of candidates) {
		try {
			return new Uint8Array(await fs.readFile(candidate));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}
	try {
		const match = (await fs.readdir(blobDir)).find(name => name.startsWith(`${sha256}.`));
		if (match) return new Uint8Array(await fs.readFile(path.join(blobDir, match)));
	} catch {
		// Unreadable store: report the blob as missing below.
	}
	return undefined;
}

/**
 * Collect every blob reference from the transcripts, in transcript order and
 * deduplicated by hash. Structured image content supplies the MIME type, the
 * UI label, and the tool's origin path; text mentions still yield the hash.
 */
function scanBlobReferences(transcripts: readonly { agent: string; bytes: Uint8Array }[]): BlobReference[] {
	const seen = new Map<string, BlobReference>();
	for (const { agent, bytes } of transcripts) {
		for (const line of new TextDecoder().decode(bytes).split("\n")) {
			if (!line.includes("blob:sha256:")) continue;
			let record: {
				id?: string;
				timestamp?: string;
				message?: {
					role?: string;
					toolName?: string;
					content?: unknown;
					details?: { meta?: { source?: { value?: string } } };
				};
				data?: { toolName?: string };
			};
			try {
				record = JSON.parse(line);
			} catch {
				record = {};
			}
			const message = record.message;
			const content = Array.isArray(message?.content) ? (message.content as unknown[]) : [];
			const imageMeta = new Map<string, { mimeType?: string; label?: string }>();
			let lastText: string | undefined;
			for (const item of content) {
				if (!item || typeof item !== "object") continue;
				const part = item as { type?: string; text?: string; data?: string; mimeType?: string };
				if (part.type === "text" && typeof part.text === "string") lastText = part.text;
				if (part.type !== "image" || typeof part.data !== "string") continue;
				const match = /^blob:sha256:([0-9a-f]{64})$/.exec(part.data);
				if (!match) continue;
				const label = lastText?.trim();
				imageMeta.set(match[1]!, {
					mimeType: part.mimeType,
					label:
						label && /^\[Image #\d/.test(label)
							? label.length > 120
								? `${label.slice(0, 117)}…`
								: label
							: undefined,
				});
			}
			for (const match of line.matchAll(BLOB_REF)) {
				const sha256 = match[1]!;
				if (seen.has(sha256)) continue;
				const meta = imageMeta.get(sha256);
				seen.set(sha256, {
					sha256,
					agent,
					mimeType: meta?.mimeType,
					label: meta?.label,
					source: message?.details?.meta?.source?.value,
					entryId: record.id,
					timestamp: record.timestamp,
					role: message?.role,
					tool: message?.toolName ?? record.data?.toolName,
				});
			}
		}
	}
	return [...seen.values()];
}


export interface ArchiveManifest {
	format: "omp-session-archive/v1";
	generatedAt: string;
	source: { sessionFile: string; sessionId: string; cwd: string; title?: string };
	main: { entries: number; bytes: number };
	subagents: SubagentEntry[];
	artifacts: { file: string; bytes: number }[];
	/** Chat attachments and photos resolved from `blob:sha256:` references. */
	attachments: AttachmentEntry[];
	agents: unknown;
	jobs: unknown;
	totals: { files: number; bytes: number };
	omitted: string[];
}

export interface ArchiveOptions {
	sessionFile: string;
	sessionId: string;
	cwd: string;
	title?: string;
	/** Live agent registry snapshot (per-agent state captured by the extension). */
	agents?: unknown;
	/** Live async-job snapshot(s) captured by the extension while the session ran. */
	liveJobs?: unknown;
	/** Include every file under the session artifact directory (logs, blobs). */
	includeArtifacts: boolean;
	/** Copy images/attachments referenced from the transcripts (default: true). */
	includeAttachments?: boolean;
	/** omp blob store to resolve `blob:sha256:` references from; auto-detected when omitted. */
	blobDir?: string;
	/** Standalone HTML export to embed as `viewer.html`. */
	viewerHtmlPath?: string;
	/**
	 * Serialized transcript used when `sessionFile` has not been materialized on
	 * disk yet (a lazy session's first turn). The in-process caller supplies it
	 * from the session manager.
	 */
	sessionJsonl?: Uint8Array;
	/** Notes about content intentionally left out, merged into the manifest. */
	omitted?: string[];
	now?: Date;
}

interface WalkedFile {
	rel: string;
	abs: string;
	bytes: number;
}

async function walkFiles(root: string, rel = ""): Promise<WalkedFile[]> {
	const dir = rel ? path.join(root, rel) : root;
	let dirents: Dirent[];
	try {
		dirents = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return [];
		throw err;
	}
	const out: WalkedFile[] = [];
	for (const dirent of dirents) {
		const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
		const abs = path.join(root, childRel);
		if (dirent.isDirectory()) {
			out.push(...(await walkFiles(root, childRel)));
		} else if (dirent.isFile()) {
			const stat = await fs.stat(abs);
			out.push({ rel: childRel, abs, bytes: stat.size });
		}
		// Symlinks are skipped: the artifact tree is written by the session, and a
		// link could otherwise pull in a file outside the session directory.
	}
	return out;
}

function countJsonlEntries(bytes: Uint8Array): number {
	const text = new TextDecoder().decode(bytes);
	let count = 0;
	for (const line of text.split("\n")) if (line.trim().length > 0) count++;
	return count;
}

/** True for the session's own transcript or an advisor transcript; not a subagent. */
function isMainOrAdvisorTranscript(rel: string): boolean {
	if (rel.endsWith(".bak") || rel.includes(".bak-")) return true;
	const base = rel.slice(rel.lastIndexOf("/") + 1);
	return base.startsWith("__advisor");
}

function parseAttributes(tag: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const match of tag.matchAll(/([A-Za-z_][\w-]*)="([^"]*)"/g)) out[match[1]!] = match[2]!;
	return out;
}

/** Structural view of the extension's live `AgentRecord` (kept loose: no host import). */
interface AgentSummarySource {
	name?: string;
	kind?: string;
	depth?: number;
	parentId?: string;
	model?: string;
	tools?: unknown;
	systemPrompt?: unknown;
	endedAt?: number;
}

/** Compact per-agent index for the manifest; the full records stay in `agents.json`. */
function summarizeAgents(agents: unknown): unknown {
	if (!agents || typeof agents !== "object") return { count: 0, agents: [] };
	const list = Object.entries(agents as Record<string, AgentSummarySource>).map(([id, record]) => ({
		id,
		name: record.name,
		kind: record.kind,
		depth: record.depth,
		parentId: record.parentId,
		model: record.model,
		tools: Array.isArray(record.tools) ? record.tools.length : undefined,
		hasSystemPrompt: Array.isArray(record.systemPrompt),
		ended: record.endedAt !== undefined,
	}));
	return { count: list.length, agents: list };
}

/**
 * Recover background-job completions from `async-result` transcript entries.
 *
 * Every settled async job (bash, eval, async task/subagent) is delivered back
 * as a `custom_message` with `customType: "async-result"` carrying the job's
 * label, status, duration and a handle to its full output. Those entries are
 * the only durable record of a job once its row is evicted from the live job
 * manager, so the archive indexes them for the main session and every subagent.
 */
function deriveCompletedJobs(transcripts: readonly { agent: string; bytes: Uint8Array }[]): CompletedJob[] {
	const jobs: CompletedJob[] = [];
	for (const { agent, bytes } of transcripts) {
		for (const line of new TextDecoder().decode(bytes).split("\n")) {
			if (!line.includes(ASYNC_RESULT_MARKER)) continue;
			let entry: { id?: string; timestamp?: string; content?: string };
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const content = typeof entry.content === "string" ? entry.content : "";
			const headline = /Background job (.+?) has (completed|failed|been cancelled)/.exec(content);
			if (!headline) continue;
			const result = /<([a-z]+)-result\b([^>]*)>/.exec(content);
			const attrs = result ? parseAttributes(result[2]!) : {};
			const metaMatch = /<meta\b([^>]*)\/>/.exec(content);
			const meta = metaMatch ? parseAttributes(metaMatch[1]!) : {};
			jobs.push({
				agent,
				entryId: entry.id,
				at: entry.timestamp,
				label: headline[1]!,
				status: attrs.status ?? headline[2],
				jobId: attrs.id,
				jobAgent: attrs.agent,
				duration: attrs.duration,
				lines: meta.lines,
				size: meta.size,
				fullOutput: /full-output="([^"]+)"/.exec(content)?.[1],
			});
		}
	}
	return jobs;
}

/**
 * Build the archive zip: main transcript, every subagent transcript, all
 * artifact/log files, live job state, the HTML viewer, and a manifest.
 */
export async function buildSessionArchive(opts: ArchiveOptions): Promise<{ zip: Uint8Array; manifest: ArchiveManifest }> {
	const now = opts.now ?? new Date();
	let sessionBytes: Uint8Array;
	try {
		sessionBytes = new Uint8Array(await fs.readFile(opts.sessionFile));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !opts.sessionJsonl) throw err;
		sessionBytes = opts.sessionJsonl;
	}
	const artifactDir = opts.sessionFile.endsWith(JSONL_SUFFIX) ? opts.sessionFile.slice(0, -JSONL_SUFFIX.length) : undefined;

	const walked = opts.includeArtifacts && artifactDir ? await walkFiles(artifactDir) : [];
	const omitted: string[] = [...(opts.omitted ?? [])];
	const subagents: SubagentEntry[] = [];
	const artifacts: { file: string; bytes: number }[] = [];
	const entries: ZipEntry[] = [];
	const transcripts: { agent: string; bytes: Uint8Array }[] = [{ agent: "main", bytes: sessionBytes }];

	for (const file of walked) {
		const bytes = new Uint8Array(await fs.readFile(file.abs));
		entries.push({ name: `artifacts/${file.rel}`, data: bytes });
		artifacts.push({ file: `artifacts/${file.rel}`, bytes: file.bytes });
		if (!file.rel.endsWith(JSONL_SUFFIX) || isMainOrAdvisorTranscript(file.rel)) continue;
		const key = file.rel.slice(0, -JSONL_SUFFIX.length);
		transcripts.push({ agent: key, bytes });
		const tombstone = walked.some(w => w.rel === `${file.rel}.tombstone`);
		subagents.push({
			key,
			file: `artifacts/${file.rel}`,
			entries: countJsonlEntries(bytes),
			bytes: file.bytes,
			aborted: tombstone,
		});
	}
	subagents.sort((a, b) => a.key.localeCompare(b.key));

	const attachments: AttachmentEntry[] = [];
	if (opts.includeAttachments ?? true) {
		const references = scanBlobReferences(transcripts);
		const blobDir = opts.blobDir ?? (references.length > 0 ? await locateBlobDir(opts.sessionFile) : undefined);
		if (references.length > 0 && !blobDir) {
			omitted.push(`attachments/: omp blob store not found (${references.length} referenced files)`);
		}
		const used = new Set<string>();
		for (const ref of references) {
			const bytes = await readBlob(blobDir, ref.sha256, ref.mimeType);
			if (!bytes) {
				omitted.push(`attachments/${ref.sha256.slice(0, 8)}: blob not found in the omp blob store`);
				continue;
			}
			const mimeType = ref.mimeType ?? sniffMime(bytes) ?? "application/octet-stream";
			const ext = MIME_EXT[mimeType] ?? MIME_EXT[sniffMime(bytes) ?? ""] ?? "bin";
			const index = attachments.length + 1;
			const kind = mimeType.startsWith("image/") ? "photo" : "file";
			const numbered = `${kind}-${String(index).padStart(2, "0")}`;
			let file = `attachments/${numbered}-${ref.sha256.slice(0, 8)}.${ext}`;
			// Two distinct blobs can share an 8-hex prefix; widen until the name is unique.
			for (let prefix = 12; used.has(file); prefix += 4) {
				file = `attachments/${numbered}-${ref.sha256.slice(0, prefix)}.${ext}`;
			}
			used.add(file);
			attachments.push({
				index,
				file,
				sha256: ref.sha256,
				mimeType,
				bytes: bytes.length,
				agent: ref.agent,
				entryId: ref.entryId,
				timestamp: ref.timestamp,
				role: ref.role,
				tool: ref.tool,
				label: ref.label,
				source: ref.source,
			});
			entries.push({ name: file, data: bytes });
		}
		if (attachments.length > 0) {
			entries.push({ name: "attachments/INDEX.md", data: new TextEncoder().encode(renderAttachmentIndex(attachments)) });
		}
	}

	const jobs = { live: opts.liveJobs ?? null, completed: deriveCompletedJobs(transcripts) };
	const liveAgents: string[] = [];
	if (opts.liveJobs && typeof opts.liveJobs === "object" && "agents" in opts.liveJobs) {
		const liveAgentsField = opts.liveJobs.agents;
		if (liveAgentsField && typeof liveAgentsField === "object") liveAgents.push(...Object.keys(liveAgentsField));
	}
	entries.push({ name: "session.jsonl", data: sessionBytes });
	entries.push({ name: "agents.json", data: encodeJson(opts.agents ?? {}) });
	entries.push({ name: "jobs.json", data: encodeJson(jobs) });

	if (opts.viewerHtmlPath) {
		try {
			entries.push({ name: "viewer.html", data: new Uint8Array(await fs.readFile(opts.viewerHtmlPath)) });
		} catch (err) {
			omitted.push(`viewer.html: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	const aggregateBytes = entries.reduce((sum, e) => sum + e.data.length, 0);
	const manifest: ArchiveManifest = {
		format: "omp-session-archive/v1",
		generatedAt: now.toISOString(),
		source: {
			sessionFile: opts.sessionFile,
			sessionId: opts.sessionId,
			cwd: opts.cwd,
			...(opts.title ? { title: opts.title } : {}),
		},
		main: { entries: countJsonlEntries(sessionBytes), bytes: sessionBytes.length },
		subagents,
		artifacts,
		attachments,
		agents: summarizeAgents(opts.agents),
		jobs: { liveAgents, completed: jobs.completed.length, completedJobs: jobs.completed },
		totals: { files: entries.length + 2, bytes: aggregateBytes },
		omitted,
	};
	entries.unshift({ name: "manifest.json", data: encodeJson(manifest) });
	entries.push({ name: "README.md", data: new TextEncoder().encode(renderReadme(manifest)) });

	return { zip: createZip(entries, now), manifest };
}

function encodeJson(value: unknown): Uint8Array {
	return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

function renderAttachmentIndex(attachments: readonly AttachmentEntry[]): string {
	const rows = attachments.map(a => {
		const context = [
			a.role === "user" ? "user message" : a.role,
			a.tool ? `\`${a.tool}\`` : undefined,
			a.agent !== "main" ? `agent \`${a.agent}\`` : undefined,
			a.label ?? a.source,
			a.entryId ? `entry \`${a.entryId}\`` : undefined,
			a.timestamp,
		]
			.filter(Boolean)
			.join(", ")
			.replace(/\|/g, "\\|");
		return `| ${a.index} | \`${a.file.slice("attachments/".length)}\` | ${a.mimeType} | ${a.bytes} | \`${a.sha256}\` | ${context || "—"} |`;
	});
	return `# Attachments

Chat attachments and photos referenced by the session transcripts, copied out of
the omp blob store in first-reference order. The transcripts keep their original
\`blob:sha256:\` references (image bytes are not stored in the JSONL), so these
files are the durable copy.

| # | file | mime | bytes | sha256 | source |
| --- | --- | --- | --- | --- | --- |
${rows.join("\n")}
`;
}

function renderReadme(manifest: ArchiveManifest): string {
	const jobs = manifest.jobs as { completed?: number; liveAgents?: string[] } | null | undefined;
	const completedCount = typeof jobs?.completed === "number" ? jobs.completed : 0;
	const subagentLines =
		manifest.subagents.length === 0
			? "_No subagent sessions were recorded for this session._"
			: manifest.subagents
					.map(s => `- \`${s.key}\` — ${s.entries} entries, ${s.bytes} bytes${s.aborted ? " (killed)" : ""}`)
					.join("\n");
	return `# Session archive

Generated ${manifest.generatedAt} from session \`${manifest.source.sessionId}\`.

## Layout

| Path | Contents |
| --- | --- |
| \`manifest.json\` | Index of everything below (counts, sizes, subagent list) |
| \`session.jsonl\` | The main session transcript, verbatim |
| \`agents.json\` | Live per-agent state captured while the session ran (model, system prompt, tools) |
| \`jobs.json\` | Background jobs: \`completed\` (recovered from transcripts) + \`live\` (running/recent at archive time) |
| \`artifacts/\` | Every file under the session artifact directory, verbatim |
| \`attachments/\` | Chat attachments and photos resolved from \`blob:sha256:\` references, plus \`INDEX.md\` |
| \`viewer.html\` | Standalone HTML viewer (all subagent sessions embedded) |

\`artifacts/\` is the important part: it holds each subagent's own
\`<AgentId>.jsonl\` transcript (recursively nested), the session's
\`*.bash.log\` / \`*.eval.log\` / \`*.read.log\` files with the **full, untruncated**
tool and background-job output, and \`*.jsonl.tombstone\` kill markers.

${manifest.attachments.length === 0 ? "_No chat attachments were referenced by this session._" : `\`attachments/\` holds ${manifest.attachments.length} file${manifest.attachments.length === 1 ? "" : "s"} (${manifest.attachments.filter(a => a.mimeType.startsWith("image/")).length} images), the bytes behind the transcripts' \`blob:sha256:\` references, named \`photo-NN-<sha8>.<ext>\` in first-reference order. \`attachments/INDEX.md\` maps each file to its source entry; \`manifest.json\` records the full hash.`}

## Background jobs

${completedCount} completed job${completedCount === 1 ? "" : "s"} recovered from the transcripts (main + every subagent); full list in \`jobs.json\`.${jobs?.liveAgents?.length ? ` A live snapshot of running/recent jobs for ${jobs.liveAgents.join(", ")} is also included.` : ""} Per-job output lives in the owning transcript and in \`artifacts/*.log\`.

## Subagents (${manifest.subagents.length})

${subagentLines}

## Totals

${manifest.totals.files} files, ${manifest.totals.bytes} bytes.
${manifest.omitted.length > 0 ? `\nOmitted:\n${manifest.omitted.map(o => `- ${o}`).join("\n")}\n` : ""}`;
}
