import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLikelyReadOnly, resolveSnapshotTargets } from "./bash-snapshot.js";

describe("resolveSnapshotTargets", () => {
	let tmp: string;
	let cwd: string;
	beforeEach(async () => {
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), "snap-test-"));
		cwd = path.join(tmp, "cwd");
		await fs.mkdir(cwd);
	});
	afterEach(async () => {
		await fs.rm(tmp, { recursive: true, force: true });
	});

	it("keeps absolute paths outside cwd", async () => {
		const outside = path.join(tmp, "outside.txt");
		await fs.writeFile(outside, "x");
		const targets = await resolveSnapshotTargets(`sed -i '' ${outside}`, cwd);
		expect(targets).toContain(outside);
	});

	it("ignores nonexistent absolute paths and keeps cwd targets", async () => {
		const inside = path.join(cwd, "inside.txt");
		await fs.writeFile(inside, "x");
		const targets = await resolveSnapshotTargets(`sed -i '' /nonexistent/abs.txt ${inside}`, cwd);
		expect(targets).toEqual(["inside.txt"]);
	});

	it("returns no targets for commands with no usable tokens", async () => {
		const targets = await resolveSnapshotTargets("echo hello", cwd);
		expect(targets).toEqual([]);
	});

	it("tracks relative redirect/heredoc targets", async () => {
		await fs.writeFile(path.join(cwd, "notes.txt"), "x");
		const targets = await resolveSnapshotTargets(`cat <<'EOF' > notes.txt`, cwd);
		expect(targets).toEqual(["notes.txt"]);
	});

	it("snapshots the parent dir for new files in existing subdirs", async () => {
		await fs.mkdir(path.join(cwd, "sub"));
		const targets = await resolveSnapshotTargets("echo hi > sub/new.txt", cwd);
		expect(targets).toEqual(["sub"]);
	});

	it("skips ignored directories", async () => {
		await fs.mkdir(path.join(cwd, "node_modules"));
		const targets = await resolveSnapshotTargets("rm -rf node_modules", cwd);
		expect(targets).toEqual([]);
	});

	it("does not snapshot the workspace for a '.' token", async () => {
		const targets = await resolveSnapshotTargets("docker build .", cwd);
		expect(targets).toEqual([]);
	});
});

describe("isLikelyReadOnly", () => {
	it("treats simple read-only commands as read-only", () => {
		expect(isLikelyReadOnly("ls")).toBe(true);
		expect(isLikelyReadOnly("cat file.txt")).toBe(true);
		expect(isLikelyReadOnly("git status")).toBe(true);
	});

	it("treats piped/chained read-only commands as read-only", () => {
		expect(isLikelyReadOnly("grep foo | wc -l")).toBe(true);
		expect(isLikelyReadOnly("cat a && echo b")).toBe(false); // echo is not read-only
		expect(isLikelyReadOnly("ls; pwd")).toBe(true);
	});

	it("treats redirections and substitution as not read-only", () => {
		expect(isLikelyReadOnly("echo hi > file.txt")).toBe(false);
		expect(isLikelyReadOnly("sed -i 's/a/b/' file.txt")).toBe(false);
		expect(isLikelyReadOnly("echo $(date)")).toBe(false);
	});
});
