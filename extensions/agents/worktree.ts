/**
 * §7. A child started with `worktree: true` works in its own git worktree, so
 * parallel children that edit the same repository do not overwrite each other.
 * Where the worktree goes, what it branches from and how its branch is named
 * come from the `worktrees` settings (§3). A worktree is locked with its owner's
 * host and pid, removed when its child changed nothing, and swept at the next
 * session start when its owner died before it could be removed.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import type { WorktreesSettings } from "../config/settings.js";

const run = promisify(execFile);

export interface ChildWorktree {
	/** The worktree's root. */
	path: string;
	/** The root of the main checkout; git commands on the worktree run from here. */
	repo: string;
	/** Where the child starts: the parent's directory, mapped into the worktree. */
	cwd: string;
	branch: string;
	/** The commit the worktree was created from. */
	base: string;
}

export type WorktreeState = "removed" | "kept" | "missing";

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await run("git", args, { cwd, encoding: "utf8" });
	return stdout.trim();
}

/** The lock reason that names this process as the worktree's owner. */
export function lockReason(pid = process.pid): string {
	return `pi-taskforce ${hostname()} ${pid}`;
}

/**
 * Expands `{repo}` (the main checkout), `{repoName}` (its directory name) and a
 * leading `~/` in the `dir` setting. The result must be absolute.
 */
export function worktreeDir(template: string, repo: string): string | null {
	let dir = template.replaceAll("{repoName}", basename(repo)).replaceAll("{repo}", repo).trim();
	if (dir === "~") dir = homedir();
	else if (dir.startsWith("~/")) dir = join(homedir(), dir.slice(2));
	return isAbsolute(dir) ? resolve(dir) : null;
}

/** Creates the worktree for a child, or returns why it cannot. */
export async function createWorktree(
	cwd: string,
	name: string,
	settings: WorktreesSettings,
): Promise<ChildWorktree | string> {
	// The name is one path component and part of a branch name, whoever chose it.
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || /(\.|\.lock)$/.test(name)) {
		return `${JSON.stringify(name)} is not a worktree name: use letters, digits, \`.\`, \`_\` and \`-\`, and start with a letter or digit.`;
	}
	let top: string;
	let common: string;
	try {
		top = await git(cwd, ["rev-parse", "--show-toplevel"]);
		common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	} catch {
		return `\`worktree\` needs a git repository, and ${cwd} is not in one.`;
	}
	const repo = dirname(common);
	const base = await baseCommit(top, settings.baseRef);
	if (!base) return `\`worktree\` needs a commit to branch from, and ${top} has none.`;
	const dir = worktreeDir(settings.dir, repo);
	if (!dir) return `The \`worktrees.dir\` setting ${JSON.stringify(settings.dir)} does not give an absolute path.`;
	const path = join(dir, name);
	const branch = `${settings.branchPrefix}${name}`;
	try {
		await mkdir(dir, { recursive: true });
		await excludeFromCheckout(common, repo, dir);
		await git(repo, ["worktree", "add", "--quiet", "--lock", "--reason", lockReason(), "-b", branch, path, base.commit]);
	} catch (error) {
		return `The worktree could not be created: ${message(error)}`;
	}
	return { path, repo, cwd: mapInto(top, cwd, path), branch, base: base.commit };
}

/**
 * `fresh` is the remote's default branch as last fetched, so the child starts
 * from clean mainline; `head` is the parent's current commit. `fresh` falls back
 * to HEAD in a repository with no remote default branch.
 */
async function baseCommit(top: string, baseRef: WorktreesSettings["baseRef"]): Promise<{ commit: string } | null> {
	const refs = baseRef === "fresh" ? ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master", "HEAD"] : ["HEAD"];
	for (const ref of refs) {
		const commit = await git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "");
		if (commit) return { commit };
	}
	return null;
}

/**
 * A worktree directory inside the main checkout goes into the repository's
 * `info/exclude`, so it never shows in `git status`. No tracked file changes.
 */
async function excludeFromCheckout(common: string, repo: string, dir: string): Promise<void> {
	const rel = relative(repo, dir);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
	const line = `/${rel.split("\\").join("/")}/`;
	const file = join(common, "info", "exclude");
	const text = await readFile(file, "utf8").catch(() => "");
	if (text.split("\n").some((entry) => entry.trim() === line)) return;
	await mkdir(dirname(file), { recursive: true });
	await appendFile(file, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
}

/**
 * Restores the worktree of a child that is being restarted after its worktree
 * was removed, from its branch when that still exists and from HEAD otherwise.
 * Either way it is locked again for this process.
 */
export async function ensureWorktree(tree: ChildWorktree): Promise<ChildWorktree | string> {
	try {
		if (existsSync(tree.path)) {
			await relock(tree);
			return tree;
		}
		await git(tree.repo, ["worktree", "prune"]);
		const lock = ["--lock", "--reason", lockReason()];
		const hasBranch = await git(tree.repo, ["branch", "--list", tree.branch]);
		if (hasBranch) {
			await git(tree.repo, ["worktree", "add", "--quiet", ...lock, tree.path, tree.branch]);
			return tree;
		}
		const base = await git(tree.repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
		await git(tree.repo, ["worktree", "add", "--quiet", ...lock, "-b", tree.branch, tree.path, base]);
		return { ...tree, base };
	} catch (error) {
		return `its worktree ${tree.path} could not be restored: ${message(error)}`;
	}
}

async function relock(tree: ChildWorktree): Promise<void> {
	await git(tree.repo, ["worktree", "unlock", tree.path]).catch(() => undefined);
	await git(tree.repo, ["worktree", "lock", "--reason", lockReason(), tree.path]);
}

/**
 * Called when a child's run ends and when its session shuts down. A worktree
 * with no commits past its base and no uncommitted or untracked files is
 * removed with its branch; one with changes stays, unlocked, for the parent.
 */
export async function settleWorktree(tree: ChildWorktree): Promise<WorktreeState> {
	if (!existsSync(tree.path)) return "missing";
	try {
		const dirty = await git(tree.path, ["status", "--porcelain", "--untracked-files=all"]);
		const ahead = await git(tree.path, ["rev-list", "--count", `${tree.base}..HEAD`]);
		await git(tree.repo, ["worktree", "unlock", tree.path]).catch(() => undefined);
		if (dirty || ahead !== "0") return "kept";
		await git(tree.repo, ["worktree", "remove", tree.path]);
		await git(tree.repo, ["branch", "-D", tree.branch]).catch(() => undefined);
		return "removed";
	} catch {
		return "kept";
	}
}

/**
 * §7. At session start: a worktree on a branch with the configured prefix,
 * locked by a pi-taskforce process on this host that is no longer alive, is
 * settled. Worktrees of a live process, of another host, or not locked by
 * pi-taskforce are left alone. Returns how many were removed.
 */
export async function sweepWorktrees(cwd: string, settings: WorktreesSettings): Promise<number> {
	let repo: string;
	let list: string;
	try {
		repo = dirname(await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
		list = await git(repo, ["worktree", "list", "--porcelain"]);
	} catch {
		return 0;
	}
	const prefix = `pi-taskforce ${hostname()} `;
	let removed = 0;
	for (const block of list.split("\n\n")) {
		const field = (key: string) =>
			block.split("\n").find((line) => line === key || line.startsWith(`${key} `))?.slice(key.length + 1);
		const path = field("worktree");
		const branch = field("branch")?.replace(/^refs\/heads\//, "");
		const reason = field("locked");
		if (!path || !branch?.startsWith(settings.branchPrefix) || !reason?.startsWith(prefix)) continue;
		const pid = Number(reason.slice(prefix.length));
		if (!Number.isInteger(pid) || alive(pid)) continue;
		const base = await git(repo, ["merge-base", "HEAD", branch]).catch(() => "");
		if (!base) continue;
		if ((await settleWorktree({ path, repo, cwd: path, branch, base })) === "removed") removed++;
	}
	return removed;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The goal suffix that tells the child where it works. */
export function worktreeGoalNote(tree: ChildWorktree, parentTop: string): string {
	return (
		`You work in your own git worktree at ${tree.path}, on branch \`${tree.branch}\`, created from ` +
		`${tree.base.slice(0, 12)}. Make every change there, never in ${parentTop}. ` +
		`A path in this goal under ${parentTop} means the same path under ${tree.path}.`
	);
}

/** The report line that tells the parent what happened to the worktree. */
export function worktreeNote(tree: ChildWorktree, state: WorktreeState): string {
	if (state === "removed") return "It changed nothing in its worktree, so the worktree and its branch were removed.";
	if (state === "missing") return `Its worktree ${tree.path} is gone.`;
	return (
		`It worked in the git worktree ${tree.path} on branch \`${tree.branch}\`, created from ${tree.base.slice(0, 12)}. ` +
		"Its changes, committed or not, are there. Review and merge them, then remove the worktree with " +
		"`git worktree remove` and delete the branch."
	);
}

/** The parent's checkout root, for the goal note. */
export async function checkoutTop(cwd: string): Promise<string> {
	return git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd);
}

function mapInto(top: string, cwd: string, path: string): string {
	const rel = relative(top, cwd);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return path;
	const inside = join(path, rel);
	return existsSync(inside) ? inside : path;
}

function message(error: unknown): string {
	const stderr = (error as { stderr?: unknown })?.stderr;
	const text = typeof stderr === "string" && stderr.trim() ? stderr.trim() : error instanceof Error ? error.message : String(error);
	return text.split("\n").slice(-3).join(" ");
}
