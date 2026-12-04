/**
 * Bash snapshotting — track file changes made by bash commands.
 *
 * On tool_call (bash): snapshot targeted files/dirs (APFS clone) when the
 * command names resolvable file targets. Commands with no resolvable targets
 * are skipped.
 * On tool_result: compute a unified diff and append a "bash-diff" entry.
 * Rendering happens in index.ts's entry renderer, which uses the same
 * width-aware path as the edit tools.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

interface SnapshotRecord {
	id: string;
	snapDir: string;
	cwd: string;
	command: string;
	relTargets: string[];
}

const activeSnapshots = new Map<string, SnapshotRecord>();

/** A command is read-only only if every shell segment (split on &&, ||, ;, |)
 *  is a read-only command with no redirections or substitution. */
export function isLikelyReadOnly(cmd: string): boolean {
	const segments = cmd
		.split(/&&|\|\||;|\|/)
		.map((s) => s.trim())
		.filter(Boolean);
	if (segments.length === 0) return true;
	return segments.every(isReadOnlySegment);
}

function isReadOnlySegment(segment: string): boolean {
	if (/[><`$()&]/.test(segment)) return false;
	return READ_ONLY_PREFIXES.some((prefix) => segment === prefix || segment.startsWith(`${prefix} `));
}

export async function resolveSnapshotTargets(cmd: string, cwd: string): Promise<string[]> {
	const rawTokens = cmd.match(/(?:"([^"]+)"|'([^']+)'|([^\s"'=(),:;]+))/g) ?? [];

	const candidateRelPaths = new Set<string>();
	const candidateAbsPaths = new Set<string>();

	// Skip the command name itself — it's not a path.
	const tokens = rawTokens.slice(1);
	for (const raw of tokens) {
		const token = raw.replace(/^['"]|['"]$/g, "");
		if (!token || token.startsWith("-") || token.includes("://")) continue;

		const resolved = path.resolve(cwd, token);
		const rel = path.relative(cwd, resolved);

		// The workspace root itself ("." token) — skip; snapshots are scoped.
		if (!rel) continue;

		// Absolute path outside the workspace — track it directly.
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			try {
				await fs.access(resolved);
				candidateAbsPaths.add(resolved);
			} catch {
				// Nonexistent absolute path — ignore it.
			}
			continue;
		}

		const topDir = rel.split(path.sep)[0];
		if (IGNORE_DIRS.has(topDir)) continue;

		try {
			await fs.access(resolved);
			candidateRelPaths.add(rel);
		} catch {
			// Target doesn't exist yet — snapshot its parent dir if it does,
			// so newly created files are captured. Otherwise skip the token.
			const parentRel = path.dirname(rel);
			if (parentRel && parentRel !== "." && !parentRel.startsWith("..")) {
				try {
					await fs.access(path.join(cwd, parentRel));
					candidateRelPaths.add(parentRel);
				} catch {
					// Unresolvable token — skip it.
				}
			}
		}
	}

	if (candidateRelPaths.size === 0 && candidateAbsPaths.size === 0) return [];

	const sorted = [...candidateRelPaths].sort((a, b) => a.length - b.length);
	const pruned: string[] = [];
	for (const p of sorted) {
		if (!pruned.some((parent) => p.startsWith(`${parent}${path.sep}`))) {
			pruned.push(p);
		}
	}
	return [...pruned, ...candidateAbsPaths];
}

async function cloneEntryApfs(src: string, dst: string): Promise<void> {
	await fs.mkdir(path.dirname(dst), { recursive: true });
	await execFileAsync("cp", ["-cR", src, dst]).catch(async () => {
		await execFileAsync("cp", ["-pR", src, dst]);
	});
}

async function createTargetedSnapshot(cwd: string, snapDir: string, relTargets: string[]): Promise<void> {
	await fs.mkdir(snapDir, { recursive: true });

	for (const rel of relTargets) {
		if (path.isAbsolute(rel)) {
			await cloneEntryApfs(rel, absSnapPath(snapDir, rel));
		} else {
			await cloneEntryApfs(path.join(cwd, rel), path.join(snapDir, rel));
		}
	}
}

/** Mirror an absolute path inside the snapshot dir (path-safe). */
function absSnapPath(snapDir: string, absPath: string): string {
	return path.join(snapDir, "abs", absPath.replace(/^[/\\]/, ""));
}

async function computeTargetedDiff(snapDir: string, cwd: string, relTargets: string[]): Promise<string> {
	const excludeArgs = [...IGNORE_DIRS].flatMap((dir) => ["-x", dir]);
	const patches: string[] = [];

	for (const rel of relTargets) {
		const isAbs = path.isAbsolute(rel);
		const snapTarget = isAbs ? absSnapPath(snapDir, rel) : path.join(snapDir, rel);
		const liveTarget = isAbs ? rel : path.join(cwd, rel);

		try {
			await execFileAsync("diff", ["-ruN", ...excludeArgs, snapTarget, liveTarget], {
				maxBuffer: 10 * 1024 * 1024,
			});
		} catch (err: any) {
			if (err.code === 1 && typeof err.stdout === "string") {
				const cleanSnap = snapDir.endsWith("/") ? snapDir : `${snapDir}/`;
				const cleanCwd = cwd.endsWith("/") ? cwd : `${cwd}/`;
				const base = path.basename(liveTarget);
				const normalized = err.stdout
					.replaceAll(`--- ${cleanSnap}`, "--- a/")
					.replaceAll(`+++ ${cleanCwd}`, "+++ b/")
					.replaceAll(`--- ${snapDir}`, "--- a/")
					.replaceAll(`+++ ${cwd}`, "+++ b/")
					.replaceAll(`--- ${snapTarget}`, `--- a/${base}`)
					.replaceAll(`+++ ${liveTarget}`, `+++ b/${base}`)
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

export function registerBashSnapshot(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return;
		const command = (event.input as { command?: string } | undefined)?.command ?? "";
		if (isLikelyReadOnly(command)) return;
		const relTargets = await resolveSnapshotTargets(command, ctx.cwd);
		if (relTargets.length === 0) return;
		const snapDir = path.join(os.tmpdir(), `pi-snap-${process.pid}-${event.toolCallId}`);
		const record: SnapshotRecord = {
			id: event.toolCallId,
			snapDir,
			cwd: ctx.cwd,
			command,
			relTargets,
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

	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash") return;
		const record = activeSnapshots.get(event.toolCallId);
		if (!record) return;
		activeSnapshots.delete(event.toolCallId);
		const patch = await computeTargetedDiff(record.snapDir, record.cwd, record.relTargets);
		await fs.rm(record.snapDir, { recursive: true, force: true }).catch(() => {});
		if (!patch.trim()) return;
		pi.appendEntry("bash-diff", {
			patch,
			targets: record.relTargets,
			command: record.command,
		});
	});

	pi.on("session_shutdown", async () => {
		for (const record of activeSnapshots.values()) {
			await fs.rm(record.snapDir, { recursive: true, force: true }).catch(() => {});
		}
		activeSnapshots.clear();
	});
}
