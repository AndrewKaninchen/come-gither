import { describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../src/github";
import { lfsPointer } from "../src/lfs";
import { StateStore } from "../src/state";
import { DEFAULT_TEXT_EXTENSIONS, SyncEngine } from "../src/sync";
import { FakeGitHub, FakeHttp, FakeLfs, MemFiles, jsonResponse } from "./fakes";

function mobile() {
	const files = new MemFiles();
	const state = new StateStore(files, ".obsidian/state.json");
	const progress = vi.fn();
	const gh = new FakeGitHub();
	const engine = new SyncEngine(gh, files, state, () => {}, {
		branch: "main", textExtensions: DEFAULT_TEXT_EXTENSIONS, maxAutoFetchBytes: 1048576,
		maxPushBytes: 1048576, conflictPolicy: "merge", configDir: ".obsidian",
		excludedPrefixes: ["_conflicts/"], maxDeletions: 10, lfs: new FakeLfs(),
		markdownOnly: true, onPullProgress: progress,
	});
	return { files, state, progress, gh, engine };
}

describe("Markdown sync on a phone", () => {
	it("previews thousands of tiny notes without reading remote contents or writing to disk", async () => {
		const { gh, files, engine } = mobile();
		await gh.setFiles({
			...Object.fromEntries(Array.from({length: 7300}, (_, i) => [`nested/${i}.md`, "note"])),
			"large.md": "a".repeat(1024), "lazy.md": "a".repeat(1048577),
			"existing.MD": "already here", "missing.pdf": "binary", ".obsidian/readme.md": "local",
		});
		files.writeText("existing.MD", "already here");
		const progress = vi.fn();
		const plan = await engine.preview(progress);
		expect(plan.incoming).toHaveLength(7303);
		expect(plan.incoming.slice(-3).map((row) => row.action)).toEqual(["fetch", "placeholder", "adopt"]);
		expect(plan.outgoing).toEqual([]);
		expect(gh.blobFetches).toHaveLength(0);
		expect(gh.treeFetches).toHaveLength(1);
		expect(await files.listRecursive("")).toEqual(["existing.MD"]);
		expect(progress).toHaveBeenCalled();
	});

	it("keeps excluded files on GitHub, checks pointers at pull and falls back for changed encoding", async () => {
		const { gh, files, engine, progress } = mobile();
		await gh.setFiles({
			"a.md": "hello", "b.md": "original", "c.md": lfsPointer("a".repeat(64), 2048),
			"d.md": "x".repeat(300000), "e.md": "y".repeat(300000), "f.md": "z".repeat(530000),
			"book.pdf": "binary", "image.webp": "image", ".obsidian/app.json": "{}",
		});
		files.writeText("local.jpg", "photo");
		files.writeText(".obsidian/app.json", "settings");
		const batch = vi.fn(async (ids: string[]) => {
			const data = new Map<string, ArrayBuffer>();
			for (const [name, file] of gh.filesByPath) {
				if (ids.includes(file.sha)) data.set(file.sha, name === "b.md" ? new ArrayBuffer(0) : file.bytes.slice().buffer);
			}
			return data;
		});
		Object.assign(gh, { getTextBlobs: batch });
		const plan = await engine.preview();
		expect(plan.incoming[2].action).toBe("inspect");
		expect(batch).not.toHaveBeenCalled();
		expect(await engine.pull()).toMatchObject({ fetched: 5, placeholders: 1 });
		expect(batch).toHaveBeenCalledTimes(1);
		expect(gh.blobFetches).toHaveLength(3);
		expect(files.readText("b.md")).toBe("original");
		expect(files.readText("c.md")).toBe("");
		expect(files.readText(".obsidian/app.json")).toBe("settings");
		expect(await files.stat("book.pdf")).toBeNull();
		expect(progress).toHaveBeenLastCalledWith(6, 6);
		await files.writeBinary("a.md", new TextEncoder().encode("edit").buffer);
		expect((await engine.preview()).outgoing).toEqual([{ path: "a.md", action: "modified" }]);
		await engine.push();
		expect(gh.pushedTrees[0].entries.map((e) => e.path)).toEqual(["a.md"]);
	});

	it("keeps preview local when a batch of tracked notes changes remotely", async () => {
		const { gh, files, engine } = mobile();
		await gh.setFiles({ "a.md": "one", "b.md": "two" });
		await engine.pull();
		await gh.setFiles({ "a.md": "remote", "b.md": "new" });
		gh.blobFetches.length = 0;
		expect((await engine.preview()).incoming.map((row) => row.action)).toEqual(["inspect", "inspect"]);
		expect(gh.blobFetches).toHaveLength(0);
		await files.writeBinary("a.md", new TextEncoder().encode("local").buffer);
		expect((await engine.preview()).incoming[0].action).toBe("both-changed");
	});

	it("resumes a failed batch from saved notes without pushing or overwriting edits", async () => {
		const { gh, files, engine, state } = mobile();
		await gh.setFiles(Object.fromEntries(Array.from({length: 101}, (_, i) => [`${i}.md`, String(i)])));
		files.writeText("0.md", "local");
		const batch = vi.fn(async () => new Map<string, ArrayBuffer>());
		batch.mockResolvedValueOnce(new Map()).mockRejectedValueOnce(new Error("offline"));
		Object.assign(gh, { getTextBlobs: batch });
		await expect(engine.sync()).rejects.toThrow("offline");
		expect(gh.pushedTrees).toHaveLength(0);
		expect(state.state.lastSyncedCommit).toBeNull();
		await state.load();
		await engine.pull();
		expect(files.readText("0.md")).toBe("local");
		expect(files.readText("100.md")).toBe("100");
		expect(batch).toHaveBeenCalledTimes(4);
	});
});

describe("GitHub text batches", () => {
	const clientFor = (body: unknown) => {
		const http = new FakeHttp();
		http.on("POST", "/graphql", jsonResponse(body));
		const client = new GitHubClient(http, { owner: "user", repo: "notes", token: "private", sleep: async () => {} });
		return { http, client };
	};

	it("uses immutable ids, excludes truncated or binary data and preserves UTF-8", async () => {
		const { http, client } = clientFor({ data: { repository: {
			b0: { text: "Olá", isTruncated: false }, b1: { text: "abc", isTruncated: true },
			b2: null, b3: { text: null, isTruncated: false },
		}}});
		const result = await client.getTextBlobs(["a","b","c","d"]);
		expect(http.requests[0].url).toBe("https://api.github.com/graphql");
		expect(http.bodyOf(0).query).toContain('b0: object(oid: "a")');
		expect(http.bodyOf(0).variables).toEqual({ owner: "user", repo: "notes" });
		expect(result.size).toBe(1);
		expect(new TextDecoder().decode(result.get("a"))).toBe("Olá");
	});

	it("reports errors instead of silently making thousands of individual requests", async () => {
		await expect(clientFor({ data: { repository: {} }, errors: [{message: "limit"}] }).client.getTextBlobs(["a"])).rejects.toThrow("limit");
		await expect(clientFor({}).client.getTextBlobs(["a"])).rejects.toThrow("no repository");
	});
});
