/**
 * Bash snapshotting — track file changes made by bash commands.
 *
 * On tool_call (bash): snapshot targeted files/dirs (APFS clone).
 * On tool_result: compute unified diff, render via pi-diff's renderer,
 *   push onto undo stack.
 * Commands: /bash-undo, /bash-history.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { parsePatchFiles } from "./core/diff.js";
import { lang as detectLanguage, renderSplit, resolveDiffColors } from "./review/hunk-preview.js";

const execFileAsync = promisify(execFile);

const IGNORE_DIRS = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".next",
	"dist",
	"build",
	".DS_Store",
]);

const READ_ONLY_PREFIXES = [
	"ls",
	"ll",
	"la",
	"cat",
	"bat",
	"head",
	"tail",
	"less",
	"more",
	"grep",
	"rg",
	"ag",
	"fd",
	"find",
	"tree",
	"pwd",
	"which",
	"type",
	"file",
	"stat",
	"wc",
	"du",
	"df",
	"ps",
	"env",
	"printenv",
	"git status",
	"git log",
	"git diff",
	"git show",
	"git branch",
];

const MAX_UNDO_HISTORY = 10;

interface SnapshotRecord {
	id: string;
	snapDir: string;
	cwd: string;
	command: string;
	relTargets: string[];
	timestamp: number;
	patch: string;
	changedFiles: string[];
}

const activeSnapshots = new Map<string, SnapshotRecord>();
const undoStack: SnapshotRecord[] = [];

function isLikelyReadOnly(cmd: string): boolean {
	const trimmed = cmd.trim();
	if (!trimmed) return true;
	if (/[><|;&`$()]/.test(trimmed)) return false;
	return READ_ONLY_PREFIXES.some((prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `));
}

async function resolveSnapshotTargets(cmd: string, cwd: string): Promise<string[]> {
	if (/[*?[\]{}]|>{1,2}|\b(rm|mv|cp|rsync|tar|unzip|git|npm|pnpm|yarn|pip|uv)\b/.test(cmd)) {
		return ["."];
	}

	const rawTokens = cmd.match(/(?:"([^"]+)"|'([^']+)'|([^\s"'=(),:;]+))/g) ?? [];
	const candidateRelPaths = new Set<string>();

	for (const raw of rawTokens) {
		const token = raw.replace(/^['"]|['"]$/g, "");
		if (!token || token.startsWith("-") || token.includes("://")) continue;

		const resolved = path.resolve(cwd, token);
		const rel = path.relative(cwd, resolved);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
		const topDir = rel.split(path.sep)[0];
		if (IGNORE_DIRS.has(topDir)) continue;

		try {
			await fs.access(resolved);
			candidateRelPaths.add(rel);
		} catch {
			const parentRel = path.dirname(rel);
			if (parentRel && parentRel !== "." && !parentRel.startsWith("..")) {
				try {
					await fs.access(path.join(cwd, parentRel));
					candidateRelPaths.add(parentRel);
				} catch {
					return ["."];
				}
			} else {
				return ["."];
			}
		}
	}

	if (candidateRelPaths.size === 0) return ["."];

	const sorted = [...candidateRelPaths].sort((a, b) => a.length - b.length);
	const pruned: string[] = [];
	for (const p of sorted) {
		if (!pruned.some((parent) => p.startsWith(`${parent}${path.sep}`))) {
			pruned.push(p);
		}
	}
	return pruned;
}

async function cloneEntryApfs(src: string, dst: string): Promise<void> {
	await fs.mkdir(path.dirname(dst), { recursive: true });
	await execFileAsync("cp", ["-cR", src, dst]).catch(async () => {
		await execFileAsync("cp", ["-pR", src, dst]);
	});
}

async function createTargetedSnapshot(cwd: string, snapDir: string, relTargets: string[]): Promise<void> {
	await fs.mkdir(snapDir, { recursive: true });

	if (relTargets.length === 1 && relTargets[0] === ".") {
		const entries = await fs.readdir(cwd, { withFileTypes: true });
		for (const entry of entries) {
			if (IGNORE_DIRS.has(entry.name)) continue;
			await cloneEntryApfs(path.join(cwd, entry.name), path.join(snapDir, entry.name));
		}
		return;
	}

	for (const rel of relTargets) {
		await cloneEntryApfs(path.join(cwd, rel), path.join(snapDir, rel));
	}
}

async function computeTargetedDiff(snapDir: string, cwd: string, relTargets: string[]): Promise<string> {
	const excludeArgs = [...IGNORE_DIRS].flatMap((dir) => ["-x", dir]);
	const patches: string[] = [];

	for (const rel of relTargets) {
		const snapTarget = rel === "." ? snapDir : path.join(snapDir, rel);
		const liveTarget = rel === "." ? cwd : path.join(cwd, rel);

		try {
			await execFileAsync("diff", ["-ruN", ...excludeArgs, snapTarget, liveTarget], {
				maxBuffer: 10 * 1024 * 1024,
			});
		} catch (err: any) {
			if (err.code === 1 && typeof err.stdout === "string") {
				const cleanSnap = snapDir.endsWith("/") ? snapDir : `${snapDir}/`;
				const cleanCwd = cwd.endsWith("/") ? cwd : `${cwd}/`;
				const normalized = err.stdout
					.replaceAll(`--- ${cleanSnap}`, "--- a/")
					.replaceAll(`+++ ${cleanCwd}`, "+++ b/")
					.replaceAll(`--- ${snapDir}`, "--- a/")
					.replaceAll(`+++ ${cwd}`, "+++ b/")
					.split("\n")
					.filter((l: string) => !l.startsWith("diff -ruN "))
					.map((l: string) => l.replace(/^((?:---|\+\+\+) \S+)\t.*$/, "$1"))
					.join("\n");
				patches.push(normalized.trimEnd());
			}
		}
	}

	return patches.join("\n");
}

function extractChangedFiles(patch: string): string[] {
	const files = new Set<string>();
	for (const line of patch.split("\n")) {
		if (line.startsWith("+++ b/")) {
			const file = line.slice(6).trim();
			if (file && file !== "/dev/null") files.add(file);
		} else if (line.startsWith("--- a/")) {
			const file = line.slice(6).trim();
			if (file && file !== "/dev/null") files.add(file);
		}
	}
	return [...files];
}

async function restoreSnapshot(record: SnapshotRecord): Promise<void> {
	const removeExtraneous = async (snapPath: string, livePath: string) => {
		const liveStat = await fs.lstat(livePath).catch(() => null);
		if (!liveStat) return;
		const snapStat = await fs.lstat(snapPath).catch(() => null);
		if (!snapStat) {
			await fs.rm(livePath, { recursive: true, force: true });
			return;
		}
		if (liveStat.isDirectory() && snapStat.isDirectory()) {
			const liveEntries = await fs.readdir(livePath);
			for (const name of liveEntries) {
				if (IGNORE_DIRS.has(name)) continue;
				await removeExtraneous(path.join(snapPath, name), path.join(livePath, name));
			}
		}
	};

	for (const rel of record.relTargets) {
		const snapTarget = rel === "." ? record.snapDir : path.join(record.snapDir, rel);
		const liveTarget = rel === "." ? record.cwd : path.join(record.cwd, rel);

		await removeExtraneous(snapTarget, liveTarget);

		const snapStat = await fs.lstat(snapTarget).catch(() => null);
		if (!snapStat) continue;

		if (rel === ".") {
			const entries = await fs.readdir(snapTarget);
			for (const name of entries) {
				if (IGNORE_DIRS.has(name)) continue;
				const dst = path.join(liveTarget, name);
				await fs.rm(dst, { recursive: true, force: true });
				await cloneEntryApfs(path.join(snapTarget, name), dst);
			}
		} else {
			await fs.rm(liveTarget, { recursive: true, force: true });
			await cloneEntryApfs(snapTarget, liveTarget);
		}
	}
}

function formatRelativeTime(timestamp: number): string {
	const diffSec = Math.max(1, Math.floor((Date.now() - timestamp) / 1000));
	if (diffSec < 60) return `${diffSec}s ago`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	return `${diffHr}h ago`;
}

async function confirmAndRevertRecord(
	recordIndex: number,
	skipConfirm: boolean,
	ctx: {
		hasUI: boolean;
		ui: {
			confirm: (title: string, body: string) => Promise<boolean>;
			notify: (msg: string, level: "info" | "warning" | "error") => void;
		};
	},
): Promise<void> {
	const record = undoStack[recordIndex];
	if (!record) return;

	const scope = record.relTargets[0] === "." ? "workspace" : record.relTargets.join(", ");

	const newerRecords = undoStack.slice(recordIndex + 1);
	const overlappingNewer = newerRecords.filter((newer) =>
		newer.changedFiles.some((f) => record.changedFiles.includes(f)),
	);

	if (!skipConfirm && ctx.hasUI) {
		const allLines = record.patch.split("\n");
		const previewLines = allLines.slice(0, 35);
		const truncatedPatch =
			allLines.length > 35 ? `${previewLines.join("\n")}\n... (${allLines.length - 35} more lines)` : record.patch;

		const warningLines =
			overlappingNewer.length > 0
				? [
						`⚠️ WARNING: ${overlappingNewer.length} newer command(s) also edited these files and will be overwritten:`,
						...overlappingNewer.map((r) => `   • ${r.command.slice(0, 70)}`),
						``,
					]
				: [];

		const body = [
			...warningLines,
			`Command: ${record.command}`,
			`When:    ${formatRelativeTime(record.timestamp)}`,
			`Scope:   ${scope} (${record.changedFiles.length} file${record.changedFiles.length === 1 ? "" : "s"})`,
			`Files:   ${record.changedFiles.join(", ") || "unknown"}`,
			``,
			`Diff to revert:`,
			truncatedPatch,
		].join("\n");

		const confirmed = await ctx.ui.confirm("Revert bash changes?", body);
		if (!confirmed) {
			ctx.ui.notify("Undo cancelled — snapshot kept.", "info");
			return;
		}
	}

	const toDiscard: SnapshotRecord[] = [record];
	for (let i = undoStack.length - 1; i >= recordIndex; i--) {
		const item = undoStack[i];
		if (i === recordIndex || item.changedFiles.some((f) => record.changedFiles.includes(f))) {
			undoStack.splice(i, 1);
			if (item.id !== record.id) toDiscard.push(item);
		}
	}

	try {
		await restoreSnapshot(record);
		ctx.ui.notify(`Reverted ${record.changedFiles.length} file(s) from: ${record.command.slice(0, 60)}`, "info");
	} catch (err: any) {
		ctx.ui.notify(`Failed to undo bash changes: ${err.message}`, "error");
	} finally {
		for (const item of toDiscard) {
			await fs.rm(item.snapDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

async function renderPatch(patch: string): Promise<string> {
	const files = parsePatchFiles(patch);
	const paths = [...patch.matchAll(/^--- (?:a\/)?(.+)$/gm)].map((m) => m[1]);
	const colors = resolveDiffColors(undefined);
	const parts: string[] = [];
	for (let i = 0; i < files.length; i++) {
		const fileLang = paths[i] ? detectLanguage(paths[i]) : undefined;
		const width = Math.max(
			80,
			Math.min((process.stdout.columns || Number.parseInt(process.env.COLUMNS ?? "", 10) || 120) - 4, 200),
		);
		const body = await renderSplit(files[i], fileLang, 60, colors, width);
		if (body) parts.push(body);
	}
	return parts.join("\n");
}

export function registerBashSnapshot(pi: ExtensionAPI): void {
	if (typeof pi.registerMessageRenderer === "function") {
		pi.registerMessageRenderer("bash-diff", (message, _opt, theme) => {
			const details = message.details as
				| { patch: string; targets: string[]; command: string; rendered?: string }
				| undefined;
			if (!details?.patch) return new Text("", 0, 0);
			const scopeLabel = details.targets[0] === "." ? "workspace" : details.targets.join(", ");
			const header = theme.fg("muted", `[bash diff · scope: ${scopeLabel} · /bash-undo or /bash-history to revert]`);
			const body = details.rendered || details.patch;
			return new Text(`${header}\n${body}`, 0, 0);
		});
	}

	if (typeof pi.on === "function") {
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName !== "bash") return;
			const command = (event.input as { command?: string } | undefined)?.command ?? "";
			if (isLikelyReadOnly(command)) return;
			const relTargets = await resolveSnapshotTargets(command, ctx.cwd);
			const snapDir = path.join(os.tmpdir(), `pi-snap-${process.pid}-${event.toolCallId}`);
			const record: SnapshotRecord = {
				id: event.toolCallId,
				snapDir,
				cwd: ctx.cwd,
				command,
				relTargets,
				timestamp: Date.now(),
				patch: "",
				changedFiles: [],
			};
			try {
				await createTargetedSnapshot(ctx.cwd, snapDir, relTargets);
				activeSnapshots.set(event.toolCallId, record);
			} catch (err: any) {
				await fs.rm(snapDir, { recursive: true, force: true }).catch(() => {});
				if (ctx.hasUI) {
					ctx.ui.notify(
						`bash-diff: snapshot failed (${err?.message ?? "unknown error"}) — changes won't be tracked`,
						"warning",
					);
				}
			}
		});

		pi.on("tool_result", async (event, _ctx) => {
			if (event.toolName !== "bash") return;
			const record = activeSnapshots.get(event.toolCallId);
			if (!record) return;
			activeSnapshots.delete(event.toolCallId);
			const patch = await computeTargetedDiff(record.snapDir, record.cwd, record.relTargets);
			if (!patch.trim()) {
				await fs.rm(record.snapDir, { recursive: true, force: true }).catch(() => {});
				return;
			}
			record.patch = patch;
			record.changedFiles = extractChangedFiles(patch);
			undoStack.push(record);
			while (undoStack.length > MAX_UNDO_HISTORY) {
				const oldest = undoStack.shift();
				if (oldest) {
					await fs.rm(oldest.snapDir, { recursive: true, force: true }).catch(() => {});
				}
			}
			const rendered = await renderPatch(patch).catch((err) => {
				if (_ctx.hasUI) {
					_ctx.ui.notify(`bash-diff: render failed (${err?.message ?? err})`, "warning");
				}
				return undefined;
			});
			pi.sendMessage({
				customType: "bash-diff",
				content: patch,
				display: true,
				details: {
					patch,
					targets: record.relTargets,
					command: record.command,
					rendered,
				},
			});
		});

		if (typeof pi.registerCommand === "function") {
			pi.registerCommand("bash-undo", {
				description: "Preview and revert file changes from the most recent bash command (pass -y to skip confirm)",
				handler: async (args, ctx) => {
					if (undoStack.length === 0) {
						ctx.ui.notify("No bash changes to undo.", "info");
						return;
					}
					const skipConfirm = args.trim() === "-y" || args.trim() === "--force";
					await confirmAndRevertRecord(undoStack.length - 1, skipConfirm, ctx);
				},
			});

			pi.registerCommand("bash-history", {
				description: "Browse recent bash filesystem snapshots and revert a selected change",
				handler: async (_args, ctx) => {
					if (undoStack.length === 0) {
						ctx.ui.notify("No bash snapshots recorded in this session.", "info");
						return;
					}
					if (!ctx.hasUI) {
						ctx.ui.notify("/bash-history requires an interactive TUI.", "warning");
						return;
					}
					const reversed = [...undoStack].reverse();
					const options = reversed.map((rec, idx) => {
						const age = formatRelativeTime(rec.timestamp);
						const fileSummary =
							rec.changedFiles.length <= 2
								? rec.changedFiles.join(", ")
								: `${rec.changedFiles[0]}, ${rec.changedFiles[1]} +${rec.changedFiles.length - 2} more`;
						const shortCmd = rec.command.replace(/\s+/g, " ").slice(0, 48);
						return `#${idx + 1} (${age}) [${fileSummary}] — ${shortCmd}`;
					});
					const selected = await ctx.ui.select(
						`Select a bash snapshot to preview & revert (${undoStack.length} stored):`,
						options,
					);
					if (!selected) return;
					const selectedDisplayIdx = options.indexOf(selected);
					if (selectedDisplayIdx === -1) return;
					const stackIndex = undoStack.length - 1 - selectedDisplayIdx;
					await confirmAndRevertRecord(stackIndex, false, ctx);
				},
			});
		}

		pi.on("session_shutdown", async () => {
			for (const record of activeSnapshots.values()) {
				await fs.rm(record.snapDir, { recursive: true, force: true }).catch(() => {});
			}
			activeSnapshots.clear();
			while (undoStack.length > 0) {
				const record = undoStack.pop();
				if (!record) continue;
				await fs.rm(record.snapDir, { recursive: true, force: true }).catch(() => {});
			}
		});
	}
}
