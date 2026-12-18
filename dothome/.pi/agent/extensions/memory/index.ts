import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	addMemoryEntry,
	deleteMemoryEntry,
	generateId,
	getDeletePreview,
	type IdFactory,
	listMemorySlugs,
	MemoryError,
	readMemory,
	type SectionKind,
	updateMemoryEntry,
} from "./core";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MEMORY_DIR = resolve(EXTENSION_DIR, "..", "..", "memory");

const actions = ["list", "read", "add", "update", "delete"] as const;
const sections = ["rules", "facts"] as const;

const memoryToolSchema = Type.Object({
	action: StringEnum(actions),
	language: Type.Optional(Type.String()),
	section: Type.Optional(StringEnum(sections)),
	id: Type.Optional(Type.String()),
	text: Type.Optional(Type.String()),
});

type MemoryAction = (typeof actions)[number];

interface MemoryToolDetails {
	action: MemoryAction;
	language?: string;
	path?: string;
	id?: string;
	section?: SectionKind;
	entries?: number;
	languages?: string[];
	masked?: boolean;
	warning?: string;
	cancelled?: boolean;
}

interface MemoryExtensionOptions {
	memoryDir?: string;
	idFactory?: IdFactory;
}

function requireString(value: string | undefined, name: string, action: MemoryAction): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new MemoryError(`${name} is required for memory ${action}.`);
	}
	return value;
}

function requireText(value: string | undefined, action: MemoryAction): string {
	if (typeof value !== "string") {
		throw new MemoryError(`text is required for memory ${action}.`);
	}
	return value;
}

export function registerMemoryExtension(
	pi: ExtensionAPI,
	options: MemoryExtensionOptions = {},
): void {
	const memoryDir = options.memoryDir ?? DEFAULT_MEMORY_DIR;
	const idFactory = options.idFactory ?? generateId;

	pi.on("before_agent_start", async (event) => {
		try {
			const languages = await listMemorySlugs(memoryDir);
			if (languages.length > 0) {
				event.systemPromptOptions.sections.language_memory = languages
					.map((language) => `- ${language}`)
					.join("\n");
			} else {
				delete event.systemPromptOptions.sections.language_memory;
			}
		} catch {
			delete event.systemPromptOptions.sections.language_memory;
		}
	});

	pi.registerTool({
		name: "memory",
		label: "Memory",
		description: `Read and change global Markdown memory for a programming language.

Actions:
- list: list available language slugs.
- read: return one language file and its path. The tool adds IDs to bullets that have no ID.
- add: add one entry to a language and section (rules or facts). The file is created when missing.
- update: replace the text of one entry by ID. The entry ID stays the same.
- delete: delete one entry by ID. The tool asks you to confirm first.

Every entry is a Markdown bullet in ## Rules or ## Facts. Entry IDs use the form [mem-xxxxxxxx].
A language file can have at most 100 entries and 32 KB.
Memory files are stored in ${memoryDir}.
Change memory only when the user explicitly asks. Do not store secrets or credentials.`,
		promptSnippet: "Read and change per-language Markdown memory",
		promptGuidelines: [
			"Use memory read before you edit or review code in a language when that language appears in the <language_memory> section of the system prompt.",
			"Use memory add, memory update, or memory delete only when the user explicitly asks for a memory change. Infer the language and section from context, and ask the user when either is unclear.",
			"Do not suggest memory entries unless the user asks about memory. Never write to memory without an explicit request.",
			"Use memory read to get entry IDs before memory update or memory delete.",
			"Never use memory to store credentials, tokens, private keys, or other secrets.",
		],
		parameters: memoryToolSchema,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action;

			switch (action) {
				case "list": {
					const languages = await listMemorySlugs(memoryDir);
					const details: MemoryToolDetails = { action, languages };
					return {
						content: [
							{
								type: "text",
								text: languages.length > 0 ? languages.join("\n") : "No memory files.",
							},
						],
						details,
					};
				}

				case "read": {
					const language = requireString(params.language, "language", action);
					const result = await readMemory(memoryDir, language, idFactory);
					if (!result.exists) {
						const details: MemoryToolDetails = {
							action,
							language: result.language,
							path: result.path,
						};
						return {
							content: [
								{
									type: "text",
									text: `No memory file for ${result.language}.\nPath: ${result.path}`,
								},
							],
							details,
						};
					}

					const parts: string[] = [];
					if (result.warnings.length > 0) parts.push(...result.warnings);
					parts.push(`Path: ${result.path}`, "", result.content);

					const details: MemoryToolDetails = {
						action,
						language: result.language,
						path: result.path,
						masked: result.masked,
						entries: result.masked ? undefined : result.entries,
						warning: result.warnings.join(" ") || undefined,
					};
					return {
						content: [{ type: "text", text: parts.join("\n") }],
						details,
					};
				}

				case "add": {
					const language = requireString(params.language, "language", action);
					const section = params.section;
					if (section !== "rules" && section !== "facts") {
						throw new MemoryError('section is required for memory add. Use "rules" or "facts".');
					}
					const text = requireText(params.text, action);
					const result = await addMemoryEntry(memoryDir, language, section, text, idFactory);
					const details: MemoryToolDetails = {
						action,
						language: result.language,
						path: result.path,
						id: result.id,
						section: result.section,
						entries: result.entries,
					};
					return {
						content: [
							{
								type: "text",
								text: `Added memory entry [${result.id}] to ${result.language} (${result.section}).\nPath: ${result.path}`,
							},
						],
						details,
					};
				}

				case "update": {
					const language = requireString(params.language, "language", action);
					const id = requireString(params.id, "id", action);
					const text = requireText(params.text, action);
					const result = await updateMemoryEntry(memoryDir, language, id, text, idFactory);
					const details: MemoryToolDetails = {
						action,
						language: result.language,
						path: result.path,
						id: result.id,
						section: result.section,
						entries: result.entries,
					};
					return {
						content: [
							{
								type: "text",
								text: `Updated memory entry [${result.id}] in ${result.language} (${result.section}).\nPath: ${result.path}`,
							},
						],
						details,
					};
				}

				case "delete": {
					const language = requireString(params.language, "language", action);
					const id = requireString(params.id, "id", action);
					const preview = await getDeletePreview(memoryDir, language, id);

					if (!ctx.hasUI) {
						throw new MemoryError(
							"Delete requires an interactive UI for confirmation. No entry was deleted.",
						);
					}

					const confirmed = await ctx.ui.confirm(
						"Delete memory entry?",
						`Language: ${preview.language}\nID: ${preview.id}\nSection: ${preview.section}\n\n${preview.text}`,
					);
					if (!confirmed) {
						const details: MemoryToolDetails = {
							action,
							language: preview.language,
							path: preview.path,
							id: preview.id,
							section: preview.section,
							cancelled: true,
						};
						return {
							content: [
								{
									type: "text",
									text: `Delete cancelled for [${preview.id}] in ${preview.language}. No changes were made.`,
								},
							],
							details,
						};
					}

					const result = await deleteMemoryEntry(
						memoryDir,
						preview.language,
						preview.id,
						preview.text,
						idFactory,
					);
					const details: MemoryToolDetails = {
						action,
						language: result.language,
						path: result.path,
						id: result.id,
						section: result.section,
						entries: result.entries,
					};
					return {
						content: [
							{
								type: "text",
								text: `Deleted memory entry [${result.id}] from ${result.language} (${result.section}).\nPath: ${result.path}`,
							},
						],
						details,
					};
				}
			}
		},
	});
}

export default function memoryExtension(pi: ExtensionAPI): void {
	registerMemoryExtension(pi);
}
