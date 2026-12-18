export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export type Weekday = (typeof WEEKDAYS)[number];

const WEEKDAY_SET = new Set<string>(WEEKDAYS);

function isWeekday(value: unknown): value is Weekday {
	return typeof value === "string" && WEEKDAY_SET.has(value);
}

export interface CostRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface CostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface TimeRange {
	startMinute: number;
	endMinute: number;
}

export interface CompiledWindow {
	days?: ReadonlySet<Weekday>;
	dates?: ReadonlySet<string>;
	times: readonly TimeRange[];
	rates: CostRates;
	tiers?: readonly CostTier[];
}

export interface CompiledRule {
	provider: string;
	models: ReadonlySet<string> | "*";
	timezone: string;
	windows: readonly CompiledWindow[];
}

export interface CompiledConfig {
	rules: readonly CompiledRule[];
}

class PeakHourConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PeakHourConfigError";
	}
}

function fail(path: string, message: string): never {
	throw new PeakHourConfigError(`${path}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, path: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		fail(path, "must be a non-empty string");
	}
	return value;
}

function requireTimezone(value: unknown, path: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		fail(path, "must be a non-empty IANA timezone");
	}
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
	} catch {
		fail(path, `is not a valid IANA timezone: ${JSON.stringify(value)}`);
	}
	return value;
}

function requireRate(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		fail(path, "must be a finite number >= 0");
	}
	return value;
}

function isLeapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
	const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return lengths[month - 1] ?? 0;
}

function requireDate(value: unknown, path: string): string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		fail(path, "must be a date in YYYY-MM-DD format");
	}
	const year = Number(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = Number(value.slice(8, 10));
	if (year < 1) {
		fail(path, "year must be between 0001 and 9999");
	}
	if (month < 1 || month > 12) {
		fail(path, "month must be between 01 and 12");
	}
	const maxDay = daysInMonth(year, month);
	if (day < 1 || day > maxDay) {
		fail(path, `is not a valid calendar date (day must be between 01 and ${String(maxDay).padStart(2, "0")})`);
	}
	return value;
}

function parseStartTime(value: unknown, path: string): number {
	if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) {
		fail(path, "must be a time in HH:MM format");
	}
	const hour = Number(value.slice(0, 2));
	const minute = Number(value.slice(3, 5));
	if (hour > 23 || minute > 59) {
		fail(path, "must be between 00:00 and 23:59");
	}
	return hour * 60 + minute;
}

function parseEndTime(value: unknown, path: string): number {
	if (value === "24:00") {
		return 1440;
	}
	if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) {
		fail(path, "must be a time in HH:MM format");
	}
	const hour = Number(value.slice(0, 2));
	const minute = Number(value.slice(3, 5));
	if (hour > 23 || minute > 59) {
		fail(path, "must be between 00:01 and 24:00");
	}
	const total = hour * 60 + minute;
	if (total === 0) {
		fail(path, "must be between 00:01 and 24:00");
	}
	return total;
}

function validateRates(value: unknown, path: string): CostRates {
	if (!isRecord(value)) {
		fail(path, "must be an object");
	}
	return {
		input: requireRate(value.input, `${path}.input`),
		output: requireRate(value.output, `${path}.output`),
		cacheRead: requireRate(value.cacheRead, `${path}.cacheRead`),
		cacheWrite: requireRate(value.cacheWrite, `${path}.cacheWrite`),
	};
}

function validateTier(value: unknown, path: string): CostTier {
	if (!isRecord(value)) {
		fail(path, "must be an object");
	}
	return {
		inputTokensAbove: requireRate(value.inputTokensAbove, `${path}.inputTokensAbove`),
		input: requireRate(value.input, `${path}.input`),
		output: requireRate(value.output, `${path}.output`),
		cacheRead: requireRate(value.cacheRead, `${path}.cacheRead`),
		cacheWrite: requireRate(value.cacheWrite, `${path}.cacheWrite`),
	};
}

function validateWindow(value: unknown, path: string): CompiledWindow {
	if (!isRecord(value)) {
		fail(path, "must be an object");
	}
	if (value.days !== undefined && value.dates !== undefined) {
		fail(path, "must use either days or dates, not both");
	}

	let days: Set<Weekday> | undefined;
	if (value.days !== undefined) {
		if (!Array.isArray(value.days) || value.days.length === 0) {
			fail(`${path}.days`, "must be a non-empty array");
		}
		days = new Set<Weekday>();
		for (const [index, day] of value.days.entries()) {
			if (!isWeekday(day)) {
				fail(`${path}.days[${index}]`, "must be one of mon, tue, wed, thu, fri, sat, sun");
			}
			days.add(day);
		}
	}

	let dates: Set<string> | undefined;
	if (value.dates !== undefined) {
		if (!Array.isArray(value.dates) || value.dates.length === 0) {
			fail(`${path}.dates`, "must be a non-empty array");
		}
		dates = new Set<string>();
		for (const [index, date] of value.dates.entries()) {
			dates.add(requireDate(date, `${path}.dates[${index}]`));
		}
	}

	if (!Array.isArray(value.times) || value.times.length === 0) {
		fail(`${path}.times`, "must be a non-empty array of [start, end] pairs");
	}
	const times: TimeRange[] = value.times.map((pair, index) => {
		const pairPath = `${path}.times[${index}]`;
		if (!Array.isArray(pair) || pair.length !== 2) {
			fail(pairPath, "must be a [start, end] pair");
		}
		const startMinute = parseStartTime(pair[0], `${pairPath}[0]`);
		const endMinute = parseEndTime(pair[1], `${pairPath}[1]`);
		if (startMinute === endMinute) {
			fail(`${pairPath}[1]`, "must differ from start");
		}
		return { startMinute, endMinute };
	});

	const rates = validateRates(value.rates, `${path}.rates`);
	let tiers: CostTier[] | undefined;
	if (value.tiers !== undefined) {
		if (!Array.isArray(value.tiers)) {
			fail(`${path}.tiers`, "must be an array");
		}
		tiers = value.tiers.map((tier, index) => validateTier(tier, `${path}.tiers[${index}]`));
	}

	return { days, dates, times, rates, tiers };
}

function validateRule(value: unknown, path: string): CompiledRule {
	if (!isRecord(value)) {
		fail(path, "must be an object");
	}
	const provider = requireNonEmptyString(value.provider, `${path}.provider`);

	if (!Array.isArray(value.models) || value.models.length === 0) {
		fail(`${path}.models`, "must be a non-empty array");
	}
	const models = new Set<string>();
	let wildcard = false;
	for (const [index, model] of value.models.entries()) {
		const modelId = requireNonEmptyString(model, `${path}.models[${index}]`);
		if (modelId === "*") {
			wildcard = true;
		}
		models.add(modelId);
	}

	const timezone = requireTimezone(value.timezone, `${path}.timezone`);

	if (!Array.isArray(value.windows) || value.windows.length === 0) {
		fail(`${path}.windows`, "must be a non-empty array");
	}
	const windows = value.windows.map((window, index) => validateWindow(window, `${path}.windows[${index}]`));

	return {
		provider,
		models: wildcard ? "*" : models,
		timezone,
		windows,
	};
}

function validateConfigValue(value: unknown): CompiledConfig {
	if (!isRecord(value)) {
		fail("config", "must be an object");
	}
	if (!Array.isArray(value.rules)) {
		fail("rules", "must be an array");
	}
	return {
		rules: value.rules.map((rule, index) => validateRule(rule, `rules[${index}]`)),
	};
}

export function parseConfigText(text: string): CompiledConfig {
	const source = text.replace(/^\uFEFF/, "");
	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new PeakHourConfigError(`invalid JSON: ${detail}`);
	}
	return validateConfigValue(value);
}
