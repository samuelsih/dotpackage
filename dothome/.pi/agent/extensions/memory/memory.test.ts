import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	addMemoryEntry,
	deleteMemoryEntry,
	findSecrets,
	getDeletePreview,
	listMemorySlugs,
	MAX_BYTES,
	MemoryError,
	normalizeLanguage,
	parseMemoryDocument,
	readMemory,
	secretWarning,
	updateMemoryEntry,
} from "./core";
import { registerMemoryExtension } from "./index";

let tempDir = "";

async function createTempDir(): Promise<string> {
	tempDir = await mkdtemp(join(tmpdir(), "pi-memory-test-"));
	return tempDir;
}

async function cleanupTempDir(): Promise<void> {
	if (tempDir) {
		await rm(tempDir, { recursive: true, force: true });
		tempDir = "";
	}
}

function makeIdFactory(start = 0) {
	let counter = start;
	return () => `mem-${(++counter).toString(16).padStart(8, "0")}`;
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

function makeExtensionHarness() {
	let counter = 0;
	const idFactory = makeIdFactory(counter);
	const tools: any[] = [];
	const events = new Map<string, Array<(...args: any[]) => any>>();

	const pi = {
		registerTool(tool: any) {
			tools.push(tool);
		},
		on(name: string, handler: (...args: any[]) => any) {
			const list = events.get(name) ?? [];
			list.push(handler);
			events.set(name, list);
		},
	} as unknown as ExtensionAPI;

	registerMemoryExtension(pi, { memoryDir: tempDir, idFactory });

	return {
		tool: tools.find((tool) => tool.name === "memory"),
		events,
	};
}

function makeContext(options: { hasUI?: boolean; confirmResult?: boolean } = {}) {
	const confirms: Array<{ title: string; message: string }> = [];

	const ctx = {
		hasUI: options.hasUI ?? true,
		ui: {
			async confirm(title: string, message: string) {
				confirms.push({ title, message });
				return options.confirmResult ?? true;
			},
		},
	} as unknown as ExtensionContext;

	return { ctx, confirms };
}

describe("language slugs and parsing", () => {
	test("normalizes language slugs and symbols", () => {
		expect(normalizeLanguage("Go")).toBe("go");
		expect(normalizeLanguage("Objective C")).toBe("objective-c");
		expect(normalizeLanguage("C++")).toBe("cpp");
		expect(normalizeLanguage("C#")).toBe("csharp");
		expect(normalizeLanguage("F#")).toBe("fsharp");
		expect(normalizeLanguage("js")).toBe("js");
		expect(() => normalizeLanguage("C / C++")).toThrow(MemoryError);
		expect(() => normalizeLanguage("../go")).toThrow(MemoryError);
		expect(() => normalizeLanguage("   ")).toThrow(MemoryError);
	});

	test("parses multiline entries and ignores extra sections", () => {
		const document = parseMemoryDocument(`# go memory

## Rules

- [mem-00000001] First rule
  continued line
- [mem-00000002] Run a snippet:
  \`\`\`go
  fmt.Println("x")
  \`\`\`

## Notes

- not a memory entry
`);
		expect(document.duplicateSectionKinds).toEqual([]);
		expect(document.duplicateIds).toEqual([]);
		expect(document.entries).toHaveLength(2);
		expect(document.entries[0]).toMatchObject({
			id: "mem-00000001",
			section: "rules",
			text: "First rule\ncontinued line",
		});
		expect(document.entries[1].text).toContain('```go\nfmt.Println("x")\n```');
	});
});

describe("memory file operations", () => {
	test("creates the file and appends entries with canonical formatting", async () => {
		await createTempDir();
		try {
			const idFactory = makeIdFactory();
			const result = await addMemoryEntry(
				tempDir,
				"Go",
				"rules",
				"  Use errors with context.  ",
				idFactory,
			);
			expect(result.language).toBe("go");
			expect(result.id).toBe("mem-00000001");
			const content = await readFile(result.path, "utf8");
			expect(content).toBe(
				"# go memory\n\n## Rules\n\n- [mem-00000001] Use errors with context.\n\n## Facts\n",
			);
		} finally {
			await cleanupTempDir();
		}
	});

	test("appends entries without blank lines between them", async () => {
		await createTempDir();
		try {
			const idFactory = makeIdFactory();
			await addMemoryEntry(tempDir, "go", "rules", "Rule one", idFactory);
			await addMemoryEntry(tempDir, "go", "rules", "Rule two", idFactory);
			await addMemoryEntry(tempDir, "go", "facts", "Fact one", idFactory);
			await addMemoryEntry(tempDir, "go", "facts", "Fact two", idFactory);
			const content = await readFile(join(tempDir, "go.md"), "utf8");
			expect(content).toBe(
				"# go memory\n\n## Rules\n\n- [mem-00000001] Rule one\n- [mem-00000002] Rule two\n\n## Facts\n\n- [mem-00000003] Fact one\n- [mem-00000004] Fact two\n",
			);
		} finally {
			await cleanupTempDir();
		}
	});

	test("stores multiline entries with indented continuation", async () => {
		await createTempDir();
		try {
			const idFactory = makeIdFactory();
			const text = "Run this:\n```go\nfmt.Println(\"x\")\n```";
			const added = await addMemoryEntry(tempDir, "go", "facts", text, idFactory);
			const raw = await readFile(added.path, "utf8");
			expect(raw).toContain('  ```go\n  fmt.Println("x")\n  ```');
			const parsed = parseMemoryDocument(raw);
			expect(parsed.entries[0].text).toBe(text);
		} finally {
			await cleanupTempDir();
		}
	});

	test("read assigns missing IDs while it preserves manual content", async () => {
		await createTempDir();
		try {
			const path = join(tempDir, "go.md");
			const original = `# go memory

Extra note.

## Rules

- First rule
  continued line
- Second rule
  \`\`\`go
  fmt.Println("x")
  \`\`\`

## Custom

- keep this untouched
`;
			await writeFile(path, original, "utf8");

			expect(await readFile(path, "utf8")).toBe(original);

			const result = await readMemory(tempDir, "go", makeIdFactory());
			expect(result.entries).toBe(2);
			expect(result.idsAssigned).toBe(2);
			const updated = await readFile(path, "utf8");
			expect(updated).toContain("- [mem-00000001] First rule\n  continued line");
			expect(updated).toContain("- [mem-00000002] Second rule");
			expect(updated).toContain("Extra note.");
			expect(updated).toContain("- keep this untouched");
		} finally {
			await cleanupTempDir();
		}
	});

	test("adds a missing section and keeps extra content", async () => {
		await createTempDir();
		try {
			const path = join(tempDir, "go.md");
			await writeFile(
				path,
				"# go memory\n\nCustom note.\n\n## Rules\n\n- [mem-00000001] Rule one\n",
				"utf8",
			);
			const added = await addMemoryEntry(
				tempDir,
				"go",
				"facts",
				"Fact one",
				makeIdFactory(1),
			);
			const raw = await readFile(path, "utf8");
			expect(added.id).toBe("mem-00000002");
			expect(raw).toContain("Custom note.");
			expect(raw).toContain("## Facts\n\n- [mem-00000002] Fact one");
		} finally {
			await cleanupTempDir();
		}
	});

	test("rejects duplicate entries in the same section", async () => {
		await createTempDir();
		try {
			const idFactory = makeIdFactory();
			await addMemoryEntry(tempDir, "go", "rules", "Use errors with context.", idFactory);
			await expect(
				addMemoryEntry(tempDir, "go", "rules", "Use errors with context.", idFactory),
			).rejects.toThrow(MemoryError);
			const facts = await addMemoryEntry(tempDir, "go", "facts", "Use errors with context.", idFactory);
			expect(facts.section).toBe("facts");
		} finally {
			await cleanupTempDir();
		}
	});

	test("updates and deletes entries by stable ID", async () => {
		await createTempDir();
		try {
			const idFactory = makeIdFactory();
			const first = await addMemoryEntry(tempDir, "go", "rules", "Old rule", idFactory);
			const second = await addMemoryEntry(tempDir, "go", "rules", "Other rule", idFactory);

			const updated = await updateMemoryEntry(tempDir, "go", first.id, "New rule", idFactory);
			expect(updated.id).toBe(first.id);
			expect(updated.section).toBe("rules");
			expect(updated.text).toBe("New rule");

			const preview = await getDeletePreview(tempDir, "go", second.id);
			expect(preview.text).toBe("Other rule");
			const deleted = await deleteMemoryEntry(tempDir, "go", second.id, preview.text, idFactory);
			expect(deleted.entries).toBe(1);
			const raw = await readFile(preview.path, "utf8");
			expect(raw).toContain(`- [${first.id}] New rule`);
			expect(raw).not.toContain("Other rule");
			expect(raw).toContain("## Rules");
			expect(raw).toContain("## Facts");
		} finally {
			await cleanupTempDir();
		}
	});

	test("deletes the full multiline entry and keeps the empty file", async () => {
		await createTempDir();
		try {
			const idFactory = makeIdFactory();
			const added = await addMemoryEntry(
				tempDir,
				"go",
				"rules",
				"Line one\nLine two",
				idFactory,
			);
			const deleted = await deleteMemoryEntry(tempDir, "go", added.id, added.text, idFactory);
			expect(deleted.entries).toBe(0);
			expect(deleted.content).toContain("# go memory");
			expect(deleted.content).not.toContain("Line one");
			expect(deleted.content).not.toContain(added.id);
		} finally {
			await cleanupTempDir();
		}
	});

	test("rejects duplicate IDs and duplicate sections", async () => {
		await createTempDir();
		try {
			const duplicateIds = join(tempDir, "go.md");
			await writeFile(
				duplicateIds,
				"# go memory\n\n## Rules\n\n- [mem-00000001] One\n- [mem-00000001] Two\n",
				"utf8",
			);
			await expect(readMemory(tempDir, "go")).rejects.toThrow(/duplicate entry IDs/i);

			const duplicateSections = join(tempDir, "ts.md");
			await writeFile(
				duplicateSections,
				"# ts memory\n\n## Rules\n\n## Rules\n\n## Facts\n",
				"utf8",
			);
			await expect(readMemory(tempDir, "ts")).rejects.toThrow(/more than one/i);
		} finally {
			await cleanupTempDir();
		}
	});

	test("delete fails when the entry no longer matches the confirmation", async () => {
		await createTempDir();
		try {
			const added = await addMemoryEntry(tempDir, "go", "rules", "Rule", makeIdFactory());
			await expect(
				deleteMemoryEntry(tempDir, "go", added.id, "Different text", makeIdFactory()),
			).rejects.toThrow(/changed during confirmation/i);
		} finally {
			await cleanupTempDir();
		}
	});

	test("lists only valid Markdown language files", async () => {
		await createTempDir();
		try {
			await writeFile(join(tempDir, "go.md"), "# go memory\n", "utf8");
			await writeFile(join(tempDir, "typescript.md"), "# typescript memory\n", "utf8");
			await writeFile(join(tempDir, "Bad.md"), "# bad memory\n", "utf8");
			await writeFile(join(tempDir, "notes.txt"), "note\n", "utf8");
			await writeFile(join(tempDir, ".gitkeep"), "", "utf8");
			expect(await listMemorySlugs(tempDir)).toEqual(["go", "typescript"]);
		} finally {
			await cleanupTempDir();
		}
	});
});

describe("limits", () => {
	test("rejects the 101st entry", async () => {
		await createTempDir();
		try {
			const entries = Array.from(
				{ length: 100 },
				(_, index) => `- [mem-${index.toString(16).padStart(8, "0")}] Entry ${index}`,
			).join("\n");
			const path = join(tempDir, "go.md");
			await writeFile(path, `# go memory\n\n## Rules\n\n${entries}\n\n## Facts\n`, "utf8");
			await expect(
				addMemoryEntry(tempDir, "go", "facts", "One more", makeIdFactory(500)),
			).rejects.toThrow(/limit is 100 entries/i);
		} finally {
			await cleanupTempDir();
		}
	});

	test("blocks growth over 32 KB but allows shrinking updates and deletes", async () => {
		await createTempDir();
		try {
			const path = join(tempDir, "go.md");
			const hugeExtra = "a".repeat(MAX_BYTES + 100);
			await writeFile(
				path,
				`# go memory\n\n## Rules\n\n- [mem-00000001] Short\n\n## Notes\n\n${hugeExtra}\n`,
				"utf8",
			);
			const before = await readFile(path, "utf8");
			const shortEntry = "Tiny";

			await expect(
				updateMemoryEntry(tempDir, "go", "mem-00000001", shortEntry + "x".repeat(1000), makeIdFactory()),
			).rejects.toThrow(/32 KB/i);
			expect(await readFile(path, "utf8")).toBe(before);

			const shrunk = await updateMemoryEntry(
				tempDir,
				"go",
				"mem-00000001",
				shortEntry,
				makeIdFactory(),
			);
			expect(shrunk.text).toBe(shortEntry);

			const deleted = await deleteMemoryEntry(
				tempDir,
				"go",
				"mem-00000001",
				shrunk.text,
				makeIdFactory(),
			);
			expect(deleted.entries).toBe(0);
		} finally {
			await cleanupTempDir();
		}
	});
});

describe("secrets", () => {
	test("detects common credentials and ignores placeholders", () => {
		const fakeGithubToken = `ghp_${"A".repeat(36)}`;
		expect(findSecrets(`Use ${fakeGithubToken} here`).some((f) => f.kind === "GitHub token")).toBe(
			true,
		);
		expect(findSecrets('password = "hunter2"').some((f) => f.kind === "credential assignment")).toBe(
			true,
		);
		expect(findSecrets('password = "example"')).toEqual([]);
		expect(findSecrets("password = process.env.PASSWORD")).toEqual([]);
		expect(findSecrets('token = os.Getenv("TOKEN")')).toEqual([]);

		const privateKey = `-----BEGIN RSA PRIVATE KEY-----\nMIIEexamplebody\n-----END RSA PRIVATE KEY-----`;
		const findings = findSecrets(privateKey);
		expect(findings.some((f) => f.kind === "private key")).toBe(true);
	});

	test("blocks secret writes and masks manual files on read", async () => {
		await createTempDir();
		try {
			const fakeToken = `ghp_${"B".repeat(36)}`;
			await expect(
				addMemoryEntry(tempDir, "go", "rules", `Token is ${fakeToken}`, makeIdFactory()),
			).rejects.toThrow(/possible secret content/i);

			const path = join(tempDir, "go.md");
			const manual = `# go memory\n\n## Rules\n\n- [mem-00000001] Use token ${fakeToken}\n`;
			await writeFile(path, manual, "utf8");

			const read = await readMemory(tempDir, "go", makeIdFactory(10));
			expect(read.masked).toBe(true);
			expect(read.content).not.toContain(fakeToken);
			expect(read.content).toContain("[REDACTED: GitHub token]");
			expect(read.warnings.join(" ")).toContain("possible secret");
			expect(await readFile(path, "utf8")).toBe(manual);

			await expect(
				updateMemoryEntry(tempDir, "go", "mem-00000001", "Safe text", makeIdFactory()),
			).rejects.toThrow(/possible secret content/i);
			await expect(getDeletePreview(tempDir, "go", "mem-00000001")).rejects.toThrow(
				/possible secret content/i,
			);
		} finally {
			await cleanupTempDir();
		}
	});

	test("masks whole private key blocks and reports a warning", async () => {
		await createTempDir();
		try {
			const content = `---\n-----BEGIN PRIVATE KEY-----\nMIIEsecretbody\n-----END PRIVATE KEY-----\n---`;
			const findings = findSecrets(content);
			const warning = secretWarning(findings);
			expect(warning).toContain("private key");

			const path = join(tempDir, "go.md");
			await writeFile(path, `# go memory\n\n## Facts\n\n- [mem-00000001] Example\n\n${content}\n`, "utf8");
			const read = await readMemory(tempDir, "go", makeIdFactory());
			expect(read.masked).toBe(true);
			expect(read.content).not.toContain("MIIEsecretbody");
			expect(read.content).toContain("[REDACTED: private key]");
			expect(read.warnings.join(" ")).toContain("private key");
		} finally {
			await cleanupTempDir();
		}
	});
});

describe("memory extension", () => {
	test("registers tool actions for list, read, add, update, and delete", async () => {
		await createTempDir();
		try {
			const { tool } = makeExtensionHarness();
			const { ctx, confirms } = makeContext({ confirmResult: true });
			const execute = (params: any) => tool.execute("call", params, undefined, undefined, ctx);

			const added = await execute({
				action: "add",
				language: "Go",
				section: "rules",
				text: "Use errors with context.",
			});
			expect(resultText(added)).toContain("Added memory entry [mem-00000001]");

			const listed = await execute({ action: "list" });
			expect(resultText(listed)).toBe("go");

			const read = await execute({ action: "read", language: "go" });
			expect(resultText(read)).toContain("Path:");
			expect(resultText(read)).toContain("- [mem-00000001] Use errors with context.");

			const updated = await execute({
				action: "update",
				language: "go",
				id: "mem-00000001",
				text: "New rule",
			});
			expect(updated.details.id).toBe("mem-00000001");

			const deleted = await execute({ action: "delete", language: "go", id: "mem-00000001" });
			expect(resultText(deleted)).toContain("Deleted memory entry [mem-00000001]");
			expect(confirms[0].message).toContain("Language: go");
			expect(confirms[0].message).toContain("ID: mem-00000001");
			expect(confirms[0].message).toContain("New rule");
			expect(await readFile(join(tempDir, "go.md"), "utf8")).not.toContain("New rule");
		} finally {
			await cleanupTempDir();
		}
	});

	test("delete cancellation leaves the file unchanged and no UI fails closed", async () => {
		await createTempDir();
		try {
			const { tool } = makeExtensionHarness();
			const added = await addMemoryEntry(tempDir, "go", "rules", "Keep me", makeIdFactory());

			const cancelled = makeContext({ confirmResult: false });
			const cancelResult = await tool.execute(
				"call",
				{ action: "delete", language: "go", id: added.id },
				undefined,
				undefined,
				cancelled.ctx,
			);
			expect(cancelResult.details.cancelled).toBe(true);
			expect(await readFile(added.path, "utf8")).toContain("Keep me");

			const headless = makeContext({ hasUI: false });
			await expect(
				tool.execute(
					"call",
					{ action: "delete", language: "go", id: added.id },
					undefined,
					undefined,
					headless.ctx,
				),
			).rejects.toThrow(/requires an interactive UI/i);
			expect(await readFile(added.path, "utf8")).toContain("Keep me");
		} finally {
			await cleanupTempDir();
		}
	});

	test("prompt index lists language files and clears when empty", async () => {
		await createTempDir();
		try {
			const { events } = makeExtensionHarness();
			await writeFile(join(tempDir, "go.md"), "# go memory\n", "utf8");
			await writeFile(join(tempDir, "cpp.md"), "# cpp memory\n", "utf8");

			const promptContext = makeContext();
			const promptEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
			await events.get("before_agent_start")![0](promptEvent, promptContext.ctx);
			expect(promptEvent.systemPromptOptions.sections.language_memory).toBe("- cpp\n- go");
			expect(promptEvent.systemPromptOptions.sections.language_memory).not.toContain(tempDir);

			await rm(join(tempDir, "go.md"));
			await rm(join(tempDir, "cpp.md"));
			const emptyPromptContext = makeContext();
			const emptyEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
			await events.get("before_agent_start")![0](emptyEvent, emptyPromptContext.ctx);
			expect("language_memory" in emptyEvent.systemPromptOptions.sections).toBe(false);
		} finally {
			await cleanupTempDir();
		}
	});
});
