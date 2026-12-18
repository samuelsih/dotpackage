import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export type SectionKind = "rules" | "facts";

const MAX_ENTRIES = 100;
export const MAX_BYTES = 32 * 1024;

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID_RE = /^mem-[0-9a-f]{8}$/;
const LANGUAGE_ALIASES: Record<string, string> = {
	"c++": "cpp",
	"c#": "csharp",
	"f#": "fsharp",
};

export class MemoryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MemoryError";
	}
}

export type IdFactory = () => string;

export function generateId(): string {
	return `mem-${randomBytes(4).toString("hex")}`;
}

export function normalizeLanguage(input: string): string {
	if (typeof input !== "string") {
		throw new MemoryError("A language slug is required.");
	}

	const trimmed = input.trim();
	if (!trimmed) {
		throw new MemoryError("A language slug is required.");
	}

	let slug = trimmed.toLowerCase().replace(/\s+/g, "-");
	slug = LANGUAGE_ALIASES[slug] ?? slug;

	if (!SLUG_RE.test(slug)) {
		throw new MemoryError(
			`Invalid language "${input}". Use lowercase letters, digits, and hyphens (for example: cpp, csharp, objective-c).`,
		);
	}

	return slug;
}

function createEmptyMemoryContent(language: string): string {
	const slug = normalizeLanguage(language);
	return `# ${slug} memory\n\n## Rules\n\n## Facts\n`;
}

function listMemoryFileLanguage(fileName: string): string | undefined {
	if (!fileName.endsWith(".md")) return undefined;
	const slug = fileName.slice(0, -3);
	return SLUG_RE.test(slug) ? slug : undefined;
}

export async function listMemorySlugs(memoryDir: string): Promise<string[]> {
	let entries;
	try {
		entries = await readdir(memoryDir, { withFileTypes: true });
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		throw error;
	}

	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => listMemoryFileLanguage(entry.name))
		.filter((slug): slug is string => slug !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

interface ParsedEntry {
	id?: string;
	text: string;
	section: SectionKind;
	startLine: number;
	endLine: number;
	rawFirstLine: string;
}

interface ParsedSection {
	kind: SectionKind;
	headingLine: number;
	contentStart: number;
	endLine: number;
	entries: ParsedEntry[];
}

interface ParsedDocument {
	lines: string[];
	sections: ParsedSection[];
	entries: ParsedEntry[];
	duplicateSectionKinds: SectionKind[];
	duplicateIds: string[];
}

interface Fence {
	char: string;
	length: number;
}

function splitContentLines(content: string): string[] {
	const lines = content.replace(/\r\n?/g, "\n").split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

function serializeLines(lines: string[]): string {
	return `${lines.join("\n")}\n`;
}

function updateFence(line: string, fence: Fence | null): Fence | null {
	const trimmed = line.trimStart();
	if (!fence) {
		const match = /^(`{3,}|~{3,})/.exec(trimmed);
		if (!match) return null;
		return { char: match[1][0], length: match[1].length };
	}

	const match = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
	if (match && match[1][0] === fence.char && match[1].length >= fence.length) {
		return null;
	}
	return fence;
}

function isContinuationLine(line: string): boolean {
	return /^(?: {2,}|\t)/.test(line);
}

function stripContinuationIndent(line: string): string {
	if (line.trim() === "") return "";
	if (line.startsWith("\t")) return line.slice(1);
	if (line.startsWith("  ")) return line.slice(2);
	return line;
}

function canonicalEntryText(text: string): string {
	const lines = text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.replace(/[ \t]+$/, ""));

	while (lines.length > 0 && lines[0].trim() === "") lines.shift();
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
	if (lines.length === 0) return "";

	lines[0] = lines[0].replace(/^[ \t]+/, "");
	return lines.join("\n");
}

export function parseMemoryDocument(content: string): ParsedDocument {
	const lines = splitContentLines(content);
	const sections: ParsedSection[] = [];
	const duplicateSectionKinds: SectionKind[] = [];

	let current: ParsedSection | null = null;
	let fence: Fence | null = null;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const wasInFence = fence !== null;

		if (!wasInFence) {
			const standardHeading = /^##\s+(Rules|Facts)\s*$/i.exec(line);
			if (standardHeading) {
				if (current) {
					current.endLine = index;
					current = null;
				}
				const kind = standardHeading[1].toLowerCase() as SectionKind;
				if (sections.some((section) => section.kind === kind)) {
					duplicateSectionKinds.push(kind);
				}
				current = {
					kind,
					headingLine: index,
					contentStart: index + 1,
					endLine: lines.length,
					entries: [],
				};
				sections.push(current);
			} else if (/^#{1,2}\s+/.test(line)) {
				if (current) {
					current.endLine = index;
					current = null;
				}
			}
		}

		fence = updateFence(line, fence);
	}

	if (current) current.endLine = lines.length;

	const entries: ParsedEntry[] = [];
	for (const section of sections) {
		section.entries = parseSectionEntries(lines, section);
		entries.push(...section.entries);
	}

	const idCounts = new Map<string, number>();
	for (const entry of entries) {
		if (!entry.id) continue;
		idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1);
	}
	const duplicateIds = [...idCounts.entries()]
		.filter(([, count]) => count > 1)
		.map(([id]) => id);

	return { lines, sections, entries, duplicateSectionKinds, duplicateIds };
}

function parseSectionEntries(lines: string[], section: ParsedSection): ParsedEntry[] {
	const entries: ParsedEntry[] = [];
	let index = section.contentStart;
	let fence: Fence | null = null;

	while (index < section.endLine) {
		const line = lines[index];

		if (fence) {
			fence = updateFence(line, fence);
			index++;
			continue;
		}

		const bullet = /^- (.*)$/.exec(line);
		if (!bullet) {
			fence = updateFence(line, null);
			index++;
			continue;
		}

		const startLine = index;
		let endLine = index + 1;

		while (endLine < section.endLine) {
			const next = lines[endLine];
			if (next.trim() === "") {
				let lookahead = endLine;
				while (lookahead < section.endLine && lines[lookahead].trim() === "") {
					lookahead++;
				}
				if (lookahead < section.endLine && isContinuationLine(lines[lookahead])) {
					endLine = lookahead + 1;
					continue;
				}
				break;
			}
			if (isContinuationLine(next)) {
				endLine++;
				continue;
			}
			break;
		}

		let trimmedEnd = endLine;
		while (trimmedEnd > startLine + 1 && lines[trimmedEnd - 1].trim() === "") {
			trimmedEnd--;
		}

		const rawFirstLine = bullet[1];
		const idMatch = /^\[(mem-[0-9a-f]{8})\](?:[ \t]+(.*))?$/.exec(rawFirstLine);
		const id = idMatch?.[1];
		const firstText = idMatch ? (idMatch[2] ?? "") : rawFirstLine;
		const continuation = lines
			.slice(startLine + 1, trimmedEnd)
			.map(stripContinuationIndent);
		const text = canonicalEntryText([firstText, ...continuation].join("\n"));

		if (text) {
			entries.push({
				id,
				text,
				section: section.kind,
				startLine,
				endLine: trimmedEnd,
				rawFirstLine,
			});
		}

		index = endLine;
	}

	return entries;
}

function assertValidDocument(document: ParsedDocument): void {
	if (document.duplicateSectionKinds.length > 0) {
		const names = [...new Set(document.duplicateSectionKinds)]
			.map((kind) => (kind === "rules" ? "## Rules" : "## Facts"))
			.join(", ");
		throw new MemoryError(`Memory file has more than one ${names} section. Keep one of each section.`);
	}
	if (document.duplicateIds.length > 0) {
		throw new MemoryError(
			`Memory file has duplicate entry IDs: ${document.duplicateIds.map((id) => `[${id}]`).join(", ")}. Fix the IDs before the tool can use this file.`,
		);
	}
}

function allocateId(usedIds: Set<string>, idFactory: IdFactory): string {
	for (let attempt = 0; attempt < 1000; attempt++) {
		const id = idFactory();
		if (!ID_RE.test(id)) {
			throw new MemoryError(`ID factory returned an invalid ID: ${id}`);
		}
		if (!usedIds.has(id)) return id;
	}
	throw new MemoryError("Could not generate a unique entry ID.");
}

function tagMissingIds(
	document: ParsedDocument,
	idFactory: IdFactory = generateId,
): { lines: string[]; changed: boolean; assigned: number } {
	const lines = [...document.lines];
	const usedIds = new Set(
		document.entries.map((entry) => entry.id).filter((id): id is string => id !== undefined),
	);
	let assigned = 0;

	for (const entry of document.entries) {
		if (entry.id) continue;
		const id = allocateId(usedIds, idFactory);
		usedIds.add(id);
		lines[entry.startLine] = `- [${id}] ${entry.rawFirstLine}`;
		assigned++;
	}

	return { lines, changed: assigned > 0, assigned };
}

function formatEntryLines(id: string, text: string): string[] {
	const lines = text.split("\n");
	const output = [`- [${id}] ${lines[0]}`];
	for (const line of lines.slice(1)) {
		output.push(line === "" ? "" : `  ${line}`);
	}
	return output;
}

function insertEntryLines(
	document: ParsedDocument,
	sectionKind: SectionKind,
	entryLines: string[],
): string[] {
	const section = document.sections.find((candidate) => candidate.kind === sectionKind);
	const lines = [...document.lines];

	if (!section) {
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
		if (lines.length > 0) lines.push("");
		lines.push(`## ${sectionKind === "rules" ? "Rules" : "Facts"}`, "", ...entryLines);
		return lines;
	}

	const before = lines.slice(0, section.headingLine + 1);
	const body = lines.slice(section.headingLine + 1, section.endLine);
	while (body.length > 0 && body[body.length - 1].trim() === "") body.pop();

	const beforeRest = [...before];
	if (body.some((line) => line.trim() !== "")) {
		beforeRest.push(...body, ...entryLines);
	} else {
		beforeRest.push("", ...entryLines);
	}

	const rest = lines.slice(section.endLine);
	if (rest.length > 0) beforeRest.push("");
	beforeRest.push(...rest);
	return beforeRest;
}

function removeEntryLines(lines: string[], startLine: number, endLine: number): string[] {
	const output = [...lines];
	output.splice(startLine, endLine - startLine);
	if (
		startLine > 0 &&
		startLine < output.length &&
		output[startLine - 1].trim() === "" &&
		output[startLine].trim() === ""
	) {
		output.splice(startLine, 1);
	}
	return output;
}

interface SecretMatch {
	start: number;
	end: number;
	kind: string;
}

export interface SecretFinding {
	line: number;
	kind: string;
}

const PRIVATE_KEY_BLOCK_RE =
	/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_BEGIN_RE =
	/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;

const TOKEN_PATTERNS: Array<{ kind: string; regex: RegExp; valueGroup?: number }> = [
	{ kind: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
	{ kind: "GitHub token", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
	{ kind: "API key", regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g },
	{ kind: "AWS access key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
	{ kind: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
	{ kind: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
	{ kind: "Stripe key", regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g },
	{ kind: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
	{ kind: "npm token", regex: /\bnpm_[A-Za-z0-9]{30,}\b/g },
	{ kind: "bearer token", regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/gi, valueGroup: 1 },
];

const SECRET_KEYWORDS =
	"password|passwd|pwd|client_secret|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key";
const QUOTED_ASSIGN_RE = new RegExp(
	`\\b(?:${SECRET_KEYWORDS})\\b\\s*(?::=|=(?!=))\\s*(["'])([^"'\\n]{4,}?)\\1`,
	"gi",
);
const UNQUOTED_ASSIGN_RE = new RegExp(
	`\\b(?:${SECRET_KEYWORDS})\\b\\s*(?::=|=(?!=))\\s*([A-Za-z0-9._~+/=-]{6,})`,
	"gi",
);

function isPlaceholder(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) return true;
	if (/^(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]+>|%[A-Za-z_][A-Za-z0-9_]*%)$/.test(trimmed)) {
		return true;
	}
	if (
		/^(?:your[-_].*|example(?:[-_].*)?|changeme|change[-_]me|placeholder|redacted|secret|token|password|api[_-]?key|none|null|nil|true|false|string|value|test|\.\.\.|\*+|x+)$/i.test(
			trimmed,
		)
	) {
		return true;
	}
	if (/^(?:process\.env|os\.environ|os\.getenv|os\.Getenv|System\.getenv|ENV\[|env\.|getenv\()/.test(trimmed)) {
		return true;
	}
	return false;
}

function looksLikeUnquotedSecret(value: string): boolean {
	if (value.length < 6 || isPlaceholder(value)) return false;
	if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(value)) return false;
	return /[0-9]/.test(value) || /[-_+/=]/.test(value);
}

function lineNumberAt(content: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset; index++) {
		if (content.charCodeAt(index) === 10) line++;
	}
	return line;
}

function mergeSecretSpans(spans: SecretMatch[]): SecretMatch[] {
	const sorted = [...spans]
		.filter((span) => span.end > span.start)
		.sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: SecretMatch[] = [];

	for (const span of sorted) {
		const last = merged[merged.length - 1];
		if (last && span.start <= last.end) {
			last.end = Math.max(last.end, span.end);
		} else {
			merged.push({ ...span });
		}
	}
	return merged;
}

function findSecretMatches(content: string): SecretMatch[] {
	const spans: SecretMatch[] = [];
	const privateRanges: SecretMatch[] = [];

	PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
	for (const match of content.matchAll(PRIVATE_KEY_BLOCK_RE)) {
		const start = match.index ?? 0;
		const span = { start, end: start + match[0].length, kind: "private key" };
		spans.push(span);
		privateRanges.push(span);
	}

	PRIVATE_KEY_BEGIN_RE.lastIndex = 0;
	for (const match of content.matchAll(PRIVATE_KEY_BEGIN_RE)) {
		const start = match.index ?? 0;
		if (privateRanges.some((range) => start >= range.start && start < range.end)) continue;
		const span = { start, end: content.length, kind: "private key" };
		spans.push(span);
		privateRanges.push(span);
	}

	let offset = 0;
	for (const line of content.split("\n")) {
		const lineStart = offset;
		const lineEnd = offset + line.length;
		offset = lineEnd + 1;

		if (privateRanges.some((range) => lineStart >= range.start && lineStart < range.end)) {
			continue;
		}

		for (const pattern of TOKEN_PATTERNS) {
			pattern.regex.lastIndex = 0;
			for (const match of line.matchAll(pattern.regex)) {
				const matchStart = lineStart + (match.index ?? 0);
				let start = matchStart;
				let end = matchStart + match[0].length;
				if (pattern.valueGroup !== undefined) {
					const value = match[pattern.valueGroup];
					if (!value) continue;
					const relative = match[0].lastIndexOf(value);
					start = matchStart + relative;
					end = start + value.length;
				}
				spans.push({ start, end, kind: pattern.kind });
			}
		}

		QUOTED_ASSIGN_RE.lastIndex = 0;
		for (const match of line.matchAll(QUOTED_ASSIGN_RE)) {
			const quote = match[1];
			const value = match[2];
			if (!value || isPlaceholder(value)) continue;
			const matchStart = lineStart + (match.index ?? 0);
			const relative = match[0].indexOf(`${quote}${value}${quote}`) + 1;
			spans.push({
				start: matchStart + relative,
				end: matchStart + relative + value.length,
				kind: "credential assignment",
			});
		}

		UNQUOTED_ASSIGN_RE.lastIndex = 0;
		for (const match of line.matchAll(UNQUOTED_ASSIGN_RE)) {
			const value = match[1];
			if (!value || !looksLikeUnquotedSecret(value)) continue;
			const matchStart = lineStart + (match.index ?? 0);
			const relative = match[0].lastIndexOf(value);
			spans.push({
				start: matchStart + relative,
				end: matchStart + relative + value.length,
				kind: "credential assignment",
			});
		}
	}

	return mergeSecretSpans(spans);
}

export function findSecrets(content: string): SecretFinding[] {
	return findSecretMatches(content).map((match) => ({
		line: lineNumberAt(content, match.start),
		kind: match.kind,
	}));
}

export function secretWarning(findings: SecretFinding[]): string {
	const parts = [
		...new Set(findings.map((finding) => `line ${finding.line}: ${finding.kind}`)),
	];
	return `Warning: possible secret content found (${parts.join("; ")}). Matched values are masked.`;
}

function maskWithMatches(
	content: string,
	matches: SecretMatch[],
): { content: string; findings: SecretFinding[] } {
	const findings = matches.map((match) => ({
		line: lineNumberAt(content, match.start),
		kind: match.kind,
	}));
	let masked = content;
	for (let index = matches.length - 1; index >= 0; index--) {
		const match = matches[index];
		masked = `${masked.slice(0, match.start)}[REDACTED: ${match.kind}]${masked.slice(match.end)}`;
	}
	return { content: masked, findings };
}

function isErrno(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === code
	);
}

async function readFileIfExists(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (isErrno(error, "ENOENT")) return null;
		throw error;
	}
}

function secretWriteError(context: string, findings: SecretFinding[]): MemoryError {
	const parts = [...new Set(findings.map((finding) => `${finding.kind} on line ${finding.line}`))];
	return new MemoryError(
		`${context} contains possible secret content (${parts.join("; ")}). Memory files must not contain credentials.`,
	);
}

function formatByteLimit(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)} KB (${bytes} bytes)`;
}

interface MemoryReadResult {
	exists: boolean;
	language: string;
	path: string;
	content: string;
	entries: number;
	masked: boolean;
	warnings: string[];
	idsAssigned: number;
}

export async function readMemory(
	memoryDir: string,
	language: string,
	idFactory: IdFactory = generateId,
): Promise<MemoryReadResult> {
	const slug = normalizeLanguage(language);
	const path = join(memoryDir, `${slug}.md`);

	return withFileMutationQueue(path, async () => {
		const raw = await readFileIfExists(path);
		if (raw === null) {
			return {
				exists: false,
				language: slug,
				path,
				content: "",
				entries: 0,
				masked: false,
				warnings: [],
				idsAssigned: 0,
			};
		}

		const matches = findSecretMatches(raw);
		if (matches.length > 0) {
			const masked = maskWithMatches(raw, matches);
			return {
				exists: true,
				language: slug,
				path,
				content: masked.content,
				entries: 0,
				masked: true,
				warnings: [secretWarning(masked.findings)],
				idsAssigned: 0,
			};
		}

		const document = parseMemoryDocument(raw);
		assertValidDocument(document);
		const tagged = tagMissingIds(document, idFactory);
		const content = tagged.changed ? serializeLines(tagged.lines) : raw;
		if (tagged.changed) {
			await writeFile(path, content, "utf8");
		}

		const parsed = tagged.changed ? parseMemoryDocument(content) : document;
		return {
			exists: true,
			language: slug,
			path,
			content,
			entries: parsed.entries.length,
			masked: false,
			warnings: [],
			idsAssigned: tagged.assigned,
		};
	});
}

interface AddMemoryResult {
	language: string;
	path: string;
	id: string;
	section: SectionKind;
	text: string;
	entries: number;
	bytes: number;
	content: string;
}

export async function addMemoryEntry(
	memoryDir: string,
	language: string,
	section: SectionKind,
	text: string,
	idFactory: IdFactory = generateId,
): Promise<AddMemoryResult> {
	const slug = normalizeLanguage(language);
	if (section !== "rules" && section !== "facts") {
		throw new MemoryError('Section must be "rules" or "facts".');
	}
	const normalizedText = canonicalEntryText(text);
	if (!normalizedText) {
		throw new MemoryError("Entry text is required.");
	}
	const newTextSecrets = findSecrets(normalizedText);
	if (newTextSecrets.length > 0) {
		throw secretWriteError("Entry text", newTextSecrets);
	}

	const path = join(memoryDir, `${slug}.md`);
	await mkdir(memoryDir, { recursive: true });

	return withFileMutationQueue(path, async () => {
		const raw = await readFileIfExists(path);

		let lines: string[];
		if (raw === null) {
			lines = splitContentLines(createEmptyMemoryContent(slug));
		} else {
			const existingSecrets = findSecrets(raw);
			if (existingSecrets.length > 0) {
				throw secretWriteError(`Memory file ${path}`, existingSecrets);
			}
			const existing = parseMemoryDocument(raw);
			assertValidDocument(existing);
			lines = tagMissingIds(existing, idFactory).lines;
		}

		const content = serializeLines(lines);
		const document = parseMemoryDocument(content);
		assertValidDocument(document);

		const duplicate = document.entries.find(
			(entry) =>
				entry.section === section && canonicalEntryText(entry.text) === normalizedText,
		);
		if (duplicate) {
			throw new MemoryError(
				`Entry already exists in ${section}${duplicate.id ? ` as [${duplicate.id}]` : ""}.`,
			);
		}

		const usedIds = new Set(
			document.entries.map((entry) => entry.id).filter((id): id is string => id !== undefined),
		);
		const id = allocateId(usedIds, idFactory);
		const nextLines = insertEntryLines(document, section, formatEntryLines(id, normalizedText));
		const nextContent = serializeLines(nextLines);
		const nextDocument = parseMemoryDocument(nextContent);
		const entryCount = nextDocument.entries.length;
		const bytes = Buffer.byteLength(nextContent, "utf8");

		if (entryCount > MAX_ENTRIES) {
			throw new MemoryError(
				`Memory file would have ${entryCount} entries. The limit is ${MAX_ENTRIES} entries. Delete entries before adding more.`,
			);
		}
		if (bytes > MAX_BYTES) {
			throw new MemoryError(
				`Memory file would be ${formatByteLimit(bytes)}. The limit is 32 KB (${MAX_BYTES} bytes). Delete content before adding more.`,
			);
		}

		await writeFile(path, nextContent, "utf8");
		return {
			language: slug,
			path,
			id,
			section,
			text: normalizedText,
			entries: entryCount,
			bytes,
			content: nextContent,
		};
	});
}

interface UpdateMemoryResult {
	language: string;
	path: string;
	id: string;
	section: SectionKind;
	text: string;
	entries: number;
	bytes: number;
	content: string;
}

export async function updateMemoryEntry(
	memoryDir: string,
	language: string,
	id: string,
	text: string,
	idFactory: IdFactory = generateId,
): Promise<UpdateMemoryResult> {
	const slug = normalizeLanguage(language);
	if (!ID_RE.test(id)) {
		throw new MemoryError(`Invalid entry ID "${id}". Use an ID from memory read, such as mem-1a2b3c4d.`);
	}
	const normalizedText = canonicalEntryText(text);
	if (!normalizedText) {
		throw new MemoryError("Entry text is required.");
	}
	const newTextSecrets = findSecrets(normalizedText);
	if (newTextSecrets.length > 0) {
		throw secretWriteError("Entry text", newTextSecrets);
	}

	const path = join(memoryDir, `${slug}.md`);

	return withFileMutationQueue(path, async () => {
		const raw = await readFileIfExists(path);
		if (raw === null) {
			throw new MemoryError(`Memory file for ${slug} does not exist.`);
		}

		const existingSecrets = findSecrets(raw);
		if (existingSecrets.length > 0) {
			throw secretWriteError(`Memory file ${path}`, existingSecrets);
		}

		const original = parseMemoryDocument(raw);
		assertValidDocument(original);
		const tagged = tagMissingIds(original, idFactory);
		const baseContent = serializeLines(tagged.lines);
		const baseBytes = Buffer.byteLength(baseContent, "utf8");
		const document = parseMemoryDocument(baseContent);
		assertValidDocument(document);

		const target = document.entries.find((entry) => entry.id === id);
		if (!target) {
			throw new MemoryError(`Entry [${id}] was not found in ${slug}.`);
		}

		const duplicate = document.entries.find(
			(entry) =>
				entry.id !== id &&
				entry.section === target.section &&
				canonicalEntryText(entry.text) === normalizedText,
		);
		if (duplicate) {
			throw new MemoryError(
				`Entry already exists in ${target.section}${duplicate.id ? ` as [${duplicate.id}]` : ""}.`,
			);
		}

		const lines = [
			...document.lines.slice(0, target.startLine),
			...formatEntryLines(id, normalizedText),
			...document.lines.slice(target.endLine),
		];
		const content = serializeLines(lines);
		const nextDocument = parseMemoryDocument(content);
		const entryCount = nextDocument.entries.length;
		const bytes = Buffer.byteLength(content, "utf8");

		if (bytes > baseBytes && (entryCount > MAX_ENTRIES || bytes > MAX_BYTES)) {
			throw new MemoryError(
				`Update would grow the file to ${formatByteLimit(bytes)} with ${entryCount} entries. The limit is ${MAX_ENTRIES} entries and 32 KB (${MAX_BYTES} bytes).`,
			);
		}

		await writeFile(path, content, "utf8");
		return {
			language: slug,
			path,
			id,
			section: target.section,
			text: normalizedText,
			entries: entryCount,
			bytes,
			content,
		};
	});
}

interface DeletePreview {
	language: string;
	path: string;
	id: string;
	section: SectionKind;
	text: string;
}

export async function getDeletePreview(
	memoryDir: string,
	language: string,
	id: string,
): Promise<DeletePreview> {
	const slug = normalizeLanguage(language);
	if (!ID_RE.test(id)) {
		throw new MemoryError(`Invalid entry ID "${id}". Use an ID from memory read, such as mem-1a2b3c4d.`);
	}
	const path = join(memoryDir, `${slug}.md`);

	const raw = await readFileIfExists(path);
	if (raw === null) {
		throw new MemoryError(`Memory file for ${slug} does not exist.`);
	}

	const existingSecrets = findSecrets(raw);
	if (existingSecrets.length > 0) {
		throw secretWriteError(`Memory file ${path}`, existingSecrets);
	}

	const document = parseMemoryDocument(raw);
	assertValidDocument(document);
	const target = document.entries.find((entry) => entry.id === id);
	if (!target) {
		throw new MemoryError(`Entry [${id}] was not found in ${slug}.`);
	}

	return {
		language: slug,
		path,
		id,
		section: target.section,
		text: canonicalEntryText(target.text),
	};
}

interface DeleteMemoryResult {
	language: string;
	path: string;
	id: string;
	section: SectionKind;
	text: string;
	entries: number;
	content: string;
}

export async function deleteMemoryEntry(
	memoryDir: string,
	language: string,
	id: string,
	expectedText?: string,
	idFactory: IdFactory = generateId,
): Promise<DeleteMemoryResult> {
	const slug = normalizeLanguage(language);
	if (!ID_RE.test(id)) {
		throw new MemoryError(`Invalid entry ID "${id}". Use an ID from memory read, such as mem-1a2b3c4d.`);
	}
	const path = join(memoryDir, `${slug}.md`);

	return withFileMutationQueue(path, async () => {
		const raw = await readFileIfExists(path);
		if (raw === null) {
			throw new MemoryError(`Memory file for ${slug} does not exist.`);
		}

		const existingSecrets = findSecrets(raw);
		if (existingSecrets.length > 0) {
			throw secretWriteError(`Memory file ${path}`, existingSecrets);
		}

		const original = parseMemoryDocument(raw);
		assertValidDocument(original);
		const tagged = tagMissingIds(original, idFactory);
		const baseLines = tagged.lines;
		const document = parseMemoryDocument(serializeLines(baseLines));
		assertValidDocument(document);

		const target = document.entries.find((entry) => entry.id === id);
		if (!target) {
			throw new MemoryError(`Entry [${id}] was not found in ${slug}.`);
		}

		if (expectedText !== undefined && canonicalEntryText(target.text) !== expectedText) {
			throw new MemoryError(
				`Entry [${id}] changed during confirmation. Delete cancelled. No changes were written.`,
			);
		}

		const lines = removeEntryLines(baseLines, target.startLine, target.endLine);
		const content = serializeLines(lines);
		const nextDocument = parseMemoryDocument(content);
		await writeFile(path, content, "utf8");

		return {
			language: slug,
			path,
			id,
			section: target.section,
			text: canonicalEntryText(target.text),
			entries: nextDocument.entries.length,
			content,
		};
	});
}
