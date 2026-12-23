/** §15. `apply_patch`: Codex's own cases, and the ways a patch could damage a file. */
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createEditTool } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyPatch, parsePatch, patchFiles } from "../extensions/naming/patch.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "taskforce-patch-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const put = (name: string, content: string | Buffer) => writeFileSync(join(dir, name), content);
const get = (name: string) => readFileSync(join(dir, name), "utf8");
const apply = (...lines: string[]) => applyPatch(patch(...lines), dir);
const tree = (root: string): Record<string, string> =>
	existsSync(root)
		? Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
			.map((entry) => [relative(root, join(entry.parentPath, entry.name)), entry.isFile() ? readFileSync(join(entry.parentPath, entry.name), "latin1") : "dir"]))
		: {};

describe("§15 Codex's scenarios", () => {
	const cases = fileURLToPath(new URL("./fixtures/apply-patch", import.meta.url));
	const names = readdirSync(cases, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	it("are all here", () => expect(names).toHaveLength(25));
	it.each(names)("%s", async (name) => {
		const from = join(cases, name);
		if (existsSync(join(from, "input"))) cpSync(join(from, "input"), dir, { recursive: true });
		const before = tree(dir);
		const failed = await applyPatch(readFileSync(join(from, "patch.txt"), "utf8"), dir).then(() => false, () => true);
		// Codex keeps the hunks ahead of the one that fails; here a patch is applied whole or not at all.
		expect(tree(dir)).toEqual(name.startsWith("015_") ? before : tree(join(from, "expected")));
		expect(failed).toBe(/rejects|requires|fails|failure|missing/.test(name));
	});
});

describe("§15 a patch", () => {
	it("changes nothing when one hunk does not fit", async () => {
		put("a", "one\n");
		put("b", "two\n");
		const before = tree(dir);
		await expect(apply("*** Update File: a", "@@", "-one", "+1", "*** Add File: c", "+c", "*** Delete File: b", "*** Update File: a", "@@", "-nope", "+x"))
			.rejects.toThrow("Failed to find expected lines in a:\nnope");
		expect(tree(dir)).toEqual(before);
	});

	it("sees its own earlier hunks", async () => {
		put("a", "one\ntwo\n");
		const { text } = await apply(
			"*** Update File: a", "@@", "-one", "+1", "*** Update File: a", "@@", " 1", "-two", "+2",
			"*** Add File: n", "+x", "*** Update File: n", "@@", "-x", "+y", "+z",
		);
		expect([get("a"), get("n")]).toEqual(["1\n2\n", "y\nz\n"]);
		expect(text).toBe("Success. Updated the following files:\nA n\nM a\nM a\nM n");
	});

	it("keeps the bytes of the lines it does not change", async () => {
		// Trailing space, typographic quotes and mixed endings, none of which the patch spells out.
		put("a", "\uFEFFfirst  \r\n“quoted”\nold\r\nlast");
		await apply("*** Update File: a", "@@", " first", ' "quoted"', "-old", "+new", " last");
		expect(get("a")).toBe("\uFEFFfirst  \r\n“quoted”\nnew\r\nlast\r\n");
	});

	it("changes a first line behind a byte order mark", async () => {
		put("a", "\uFEFFone\n");
		await apply("*** Update File: a", "@@", "-one", "+1");
		expect(get("a")).toBe("\uFEFF1\n");
	});

	it("takes an empty last context line for the end of the file", async () => {
		put("a", "one\ntwo\n");
		await apply("*** Update File: a", "@@", " one", "-two", "+2", "");
		expect(get("a")).toBe("one\n2\n");
		await apply("*** Update File: a", "@@", " 2", "", "+3");
		expect(get("a")).toBe("one\n2\n\n3\n");
	});

	it("finds the right one of equal lines through its context", async () => {
		put("a", "def a():\n  x\ndef b():\n  x\n");
		await apply("*** Update File: a", "@@ def b():", "-  x", "+  y");
		expect(get("a")).toBe("def a():\n  x\ndef b():\n  y\n");
	});

	it("refuses to update a file that is not text", async () => {
		const bytes = Buffer.from([0x61, 0xff, 0xfe, 0x0a]);
		put("a", bytes);
		await expect(apply("*** Update File: a", "@@", "+x")).rejects.toThrow("not UTF-8");
		expect(readFileSync(join(dir, "a"))).toEqual(bytes);
		await apply("*** Update File: a", "*** Move to: sub/b");
		expect(readFileSync(join(dir, "sub/b"))).toEqual(bytes);
		expect(existsSync(join(dir, "a"))).toBe(false);
	});

	it("keeps the mode of a moved file, and a file moved onto itself", async () => {
		put("run", "#!/bin/sh\nold\n");
		chmodSync(join(dir, "run"), 0o755);
		const { files } = await apply("*** Update File: run", "*** Move to: bin/run", "@@", "-old", "+new");
		expect(statSync(join(dir, "bin/run")).mode & 0o777).toBe(0o755);
		expect(files).toMatchObject([{ path: "bin/run", movedFrom: "run", status: "modified" }]);
		expect(files[0]!.patch).toContain("-old\n+new");
		await apply("*** Update File: bin/run", "*** Move to: ./bin/run", "@@", "-new", "+newer");
		expect(get("bin/run")).toBe("#!/bin/sh\nnewer\n");
	});

	it("gives a file that is moved over another its own mode", async () => {
		put("run", "same\n");
		put("old", "same\n");
		chmodSync(join(dir, "run"), 0o755);
		chmodSync(join(dir, "old"), 0o644);
		await apply("*** Update File: run", "*** Move to: old");
		expect(statSync(join(dir, "old")).mode & 0o777).toBe(0o755);
		expect(existsSync(join(dir, "run"))).toBe(false);
	});

	it("takes a file that comes and goes within one patch", async () => {
		expect((await apply("*** Add File: n", "+x", "*** Delete File: n")).files).toEqual([]);
		await apply("*** Add File: n", "+x", "*** Update File: n", "*** Move to: m", "@@", "-x", "+y");
		expect(tree(dir)).toEqual({ m: "y\n" });
	});

	it("does not deadlock with an edit that waits for two of its files", async () => {
		// Pi's edit holds both spellings of a quoted name.
		for (let round = 0; round < 150; round++) {
			put("it's", "a\nb\n");
			rmSync(join(dir, "it’s"), { force: true });
			const patched = apply("*** Update File: it's", "@@", "-a", "+A", "*** Add File: it’s", "+q");
			const start = performance.now();
			while (performance.now() - start < round / 150) await new Promise((resolve) => setImmediate(resolve));
			const edits = [1, 2, 3].map(() => createEditTool(dir).execute("e", { path: "it's", edits: [{ oldText: "b", newText: "bb" }] }).catch(() => {}));
			await Promise.all([patched, ...edits]);
		}
	});

	it("writes through a link and deletes only the link", async () => {
		put("real", "one\ntwo\n");
		symlinkSync("real", join(dir, "link"));
		await apply("*** Update File: link", "@@", "-one", "+1", "*** Update File: real", "@@", "-two", "+2");
		expect(get("real")).toBe("1\n2\n");
		expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
		await apply("*** Delete File: link");
		expect(tree(dir)).toEqual({ real: "1\n2\n" });
	});

	it("says which files a failed write had already changed", async () => {
		put("a", "one\n");
		mkdirSync(join(dir, "locked"));
		chmodSync(join(dir, "locked"), 0o555);
		const run = apply("*** Update File: a", "@@", "-one", "+1", "*** Add File: locked/b", "+b");
		if (process.getuid?.() !== 0) await expect(run).rejects.toThrow(/Failed to write locked\/b: .*\nThese files were already changed: a/);
		await run.catch(() => {});
		chmodSync(join(dir, "locked"), 0o755);
	});

	it("runs patches in the order they were called, whatever order they name the files in", async () => {
		put("a", "0\n");
		put("b", "0\n");
		const step = (n: number) => {
			const files = ["a", "b"].map((name) => [`*** Update File: ${name}`, "@@", `-${n}`, `+${n + 1}`]);
			return apply(...(n % 2 ? files.reverse() : files).flat());
		};
		await Promise.all([0, 1, 2, 3, 4, 5].map(step));
		expect([get("a"), get("b")]).toEqual(["6\n", "6\n"]);
	});

	it("reports each file with its diff", async () => {
		put("a", "one\n");
		put("gone", "g\n");
		const { files } = await apply("*** Update File: a", "@@", "-one", "+1", "*** Delete File: gone", "*** Add File: new", "+n");
		expect(files.map(({ path, status }) => [path, status])).toEqual([["a", "modified"], ["gone", "deleted"], ["new", "added"]]);
		expect(files[0]!.patch).toContain("@@ -1,1 +1,1 @@\n-one\n+1");
	});

	it("names its files while it is still streaming in", () => {
		expect(patchFiles("*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-x\n*** Add File: hal")).toEqual([{ type: "update", path: "a", moveTo: "b" }]);
		expect(patchFiles(undefined)).toEqual([]);
	});

	it.each([
		["", "first line"], ["*** Begin Patch", "last line"], [patch(), "changes no file"],
		[patch("*** Update File: a"), "is empty"], [patch("*** Update File: a", "@@"), "does not contain any lines"],
		[patch("*** Add File: a", "no plus"), "not a valid hunk header"],
		[patch("*** Update File: a", "@@", "-x", "*** End Patch", "-y"), "context marker"],
	])("refuses %j", (input, message) => expect(() => parsePatch(input)).toThrow(message));

	it("takes a patch wrapped in a heredoc", () => {
		expect(parsePatch(`<<'EOF'\n${patch("*** Delete File: a")}\nEOF\n`)).toEqual([{ type: "delete", path: "a" }]);
	});
});
