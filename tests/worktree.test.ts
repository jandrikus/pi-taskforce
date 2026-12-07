import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, type WorktreesSettings } from "../extensions/config/settings.js";
import {
	createWorktree, ensureWorktree, lockReason, settleWorktree, sweepWorktrees, worktreeDir, worktreeNote, type ChildWorktree,
} from "../extensions/agents/worktree.js";

const SETTINGS: WorktreesSettings = DEFAULT_SETTINGS.worktrees;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function repo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "tf-wt-")));
	dirs.push(dir);
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "sub", "a.txt"), "a\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

function branches(dir: string): string {
	return git(dir, "branch", "--list", "taskforce/*");
}

describe("child worktrees", () => {
	it("creates a locked worktree under .pi/worktrees, hidden from git status, in the parent's subdirectory", async () => {
		const dir = repo();
		const tree = (await createWorktree(join(dir, "sub"), "worker-01234567", SETTINGS)) as ChildWorktree;
		expect(typeof tree).toBe("object");
		expect(tree.path).toBe(join(dir, ".pi", "worktrees", "worker-01234567"));
		expect(tree.cwd).toBe(join(tree.path, "sub"));
		expect(tree.repo).toBe(dir);
		expect(tree.branch).toBe("taskforce/worker-01234567");
		expect(tree.base).toBe(git(dir, "rev-parse", "HEAD"));
		expect(git(dir, "status", "--porcelain")).toBe("");
		expect(git(dir, "worktree", "list", "--porcelain")).toContain(`locked ${lockReason()}`);
		// A second worktree does not add the exclude line twice.
		await createWorktree(dir, "worker-2", SETTINGS);
		const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
		expect(exclude.split("\n").filter((line) => line === "/.pi/worktrees/")).toHaveLength(1);
	});

	it("follows the dir, branchPrefix and baseRef settings", async () => {
		const dir = repo();
		const home = realpathSync(mkdtempSync(join(tmpdir(), "tf-wt-out-")));
		dirs.push(home);
		const before = git(dir, "rev-parse", "HEAD");
		git(dir, "update-ref", "refs/remotes/origin/HEAD", before);
		git(dir, "commit", "-q", "--allow-empty", "-m", "local only");
		const settings: WorktreesSettings = { dir: `${home}/{repoName}`, baseRef: "fresh", branchPrefix: "agent/" };
		const tree = (await createWorktree(dir, "scout-1", settings)) as ChildWorktree;
		expect(tree.path).toBe(join(home, basename(dir), "scout-1"));
		expect(tree.branch).toBe("agent/scout-1");
		expect(tree.base).toBe(before);
		expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).not.toContain(home);
		// `head` takes the local commit; `fresh` without a remote falls back to it.
		const local = (await createWorktree(dir, "scout-2", { ...settings, baseRef: "head" })) as ChildWorktree;
		expect(local.base).toBe(git(dir, "rev-parse", "HEAD"));
	});

	it("puts {repo} at the main checkout when the parent works in a linked worktree", async () => {
		const dir = repo();
		const linked = join(dir, "..", `${basename(dir)}-linked`);
		dirs.push(linked);
		git(dir, "worktree", "add", "-q", "-b", "feature", linked);
		const tree = (await createWorktree(linked, "general-1", SETTINGS)) as ChildWorktree;
		expect(tree.path).toBe(join(dir, ".pi", "worktrees", "general-1"));
		expect(tree.base).toBe(git(linked, "rev-parse", "HEAD"));
	});

	it("expands the dir template and rejects a relative result", () => {
		expect(worktreeDir("{repo}/.pi/worktrees", "/r/app")).toBe("/r/app/.pi/worktrees");
		expect(worktreeDir("~/dev/worktrees/{repoName}", "/r/app")).toBe(join(homedir(), "dev/worktrees/app"));
		expect(worktreeDir("worktrees", "/r/app")).toBeNull();
	});

	it("removes an unchanged worktree and its branch", async () => {
		const dir = repo();
		const tree = (await createWorktree(dir, "aaaaaaaa-1", SETTINGS)) as ChildWorktree;
		expect(await settleWorktree(tree)).toBe("removed");
		expect(existsSync(tree.path)).toBe(false);
		expect(branches(dir)).toBe("");
	});

	it("keeps a worktree with a commit or an untracked file", async () => {
		const dir = repo();
		const committed = (await createWorktree(dir, "bbbbbbbb-1", SETTINGS)) as ChildWorktree;
		writeFileSync(join(committed.path, "b.txt"), "b\n");
		git(committed.path, "add", ".");
		git(committed.path, "commit", "-q", "-m", "b");
		expect(await settleWorktree(committed)).toBe("kept");

		const untracked = (await createWorktree(dir, "cccccccc-1", SETTINGS)) as ChildWorktree;
		writeFileSync(join(untracked.path, "c.txt"), "c\n");
		expect(await settleWorktree(untracked)).toBe("kept");
		expect(git(dir, "worktree", "list", "--porcelain")).not.toContain("locked");
		expect(worktreeNote(untracked, "kept")).toContain(untracked.path);
	});

	it("restores a removed worktree from its branch on restart", async () => {
		const dir = repo();
		const tree = (await createWorktree(dir, "dddddddd-1", SETTINGS)) as ChildWorktree;
		writeFileSync(join(tree.path, "d.txt"), "d\n");
		git(tree.path, "add", ".");
		git(tree.path, "commit", "-q", "-m", "d");
		git(dir, "worktree", "remove", "-f", "-f", tree.path);
		const restored = (await ensureWorktree(tree)) as ChildWorktree;
		expect(restored.base).toBe(tree.base);
		expect(existsSync(join(tree.path, "d.txt"))).toBe(true);
	});

	it("recreates a worktree whose branch was deleted", async () => {
		const dir = repo();
		const tree = (await createWorktree(dir, "eeeeeeee-1", SETTINGS)) as ChildWorktree;
		expect(await settleWorktree(tree)).toBe("removed");
		const again = (await ensureWorktree(tree)) as ChildWorktree;
		expect(existsSync(again.path)).toBe(true);
		expect(branches(dir)).toContain("taskforce/eeeeeeee-1");
	});

	it("sweeps unchanged worktrees of a dead process and leaves the rest", async () => {
		const dir = repo();
		const dead = await deadPid();
		const mine = (await createWorktree(dir, "live-1", SETTINGS)) as ChildWorktree;
		const orphan = (await createWorktree(dir, "dead-1", SETTINGS)) as ChildWorktree;
		const changed = (await createWorktree(dir, "dead-2", SETTINGS)) as ChildWorktree;
		writeFileSync(join(changed.path, "x.txt"), "x\n");
		const foreign = join(dir, ".pi", "other");
		git(dir, "worktree", "add", "-q", "--lock", "--reason", "by hand", "-b", "taskforce/hand", foreign);
		for (const tree of [orphan, changed]) {
			git(dir, "worktree", "unlock", tree.path);
			git(dir, "worktree", "lock", "--reason", lockReason(dead), tree.path);
		}
		expect(await sweepWorktrees(join(dir, "sub"), SETTINGS)).toBe(1);
		expect(existsSync(orphan.path)).toBe(false);
		expect(branches(dir)).not.toContain("dead-1");
		expect(existsSync(changed.path)).toBe(true);
		expect(existsSync(mine.path)).toBe(true);
		expect(existsSync(foreign)).toBe(true);
	});

	it("refuses outside a git repository", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "tf-nogit-")));
		dirs.push(dir);
		expect(await createWorktree(dir, "ffffffff-1", SETTINGS)).toMatch(/needs a git repository/);
	});
});

/** The pid of a process that has exited. */
function deadPid(): Promise<number> {
	return new Promise((done) => {
		const child = execFile("true");
		child.on("exit", () => done(child.pid!));
	});
}
