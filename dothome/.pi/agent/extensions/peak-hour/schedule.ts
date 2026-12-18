import {
	WEEKDAYS,
	type CompiledConfig,
	type CompiledRule,
	type CompiledWindow,
	type TimeRange,
	type Weekday,
} from "./config";

const WEEKDAY_BY_SHORT: Record<string, Weekday> = {
	Mon: "mon",
	Tue: "tue",
	Wed: "wed",
	Thu: "thu",
	Fri: "fri",
	Sat: "sat",
	Sun: "sun",
};

interface LocalTime {
	date: string;
	weekday: Weekday;
	minuteOfDay: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
	let formatter = formatterCache.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			weekday: "short",
			hourCycle: "h23",
		});
		formatterCache.set(timeZone, formatter);
	}
	return formatter;
}

function getLocalTime(timestampMs: number, timeZone: string): LocalTime {
	const parts = getFormatter(timeZone).formatToParts(new Date(timestampMs));
	let year = "";
	let month = "";
	let day = "";
	let hour = "";
	let minute = "";
	let weekdayShort = "";

	for (const part of parts) {
		switch (part.type) {
			case "year":
				year = part.value;
				break;
			case "month":
				month = part.value;
				break;
			case "day":
				day = part.value;
				break;
			case "hour":
				hour = part.value;
				break;
			case "minute":
				minute = part.value;
				break;
			case "weekday":
				weekdayShort = part.value;
				break;
		}
	}

	const weekday = WEEKDAY_BY_SHORT[weekdayShort];
	if (!weekday) {
		throw new Error(`peak-hour: cannot read a weekday for timezone ${timeZone}`);
	}

	return {
		date: `${year.padStart(4, "0")}-${month}-${day}`,
		weekday,
		minuteOfDay: Number(hour) * 60 + Number(minute),
	};
}

function previousDate(date: string): string {
	const year = Number(date.slice(0, 4));
	const month = Number(date.slice(5, 7));
	const day = Number(date.slice(8, 10));
	const previous = new Date(0);
	previous.setUTCFullYear(year, month - 1, day - 1);
	const previousYear = String(previous.getUTCFullYear()).padStart(4, "0");
	const previousMonth = String(previous.getUTCMonth() + 1).padStart(2, "0");
	const previousDay = String(previous.getUTCDate()).padStart(2, "0");
	return `${previousYear}-${previousMonth}-${previousDay}`;
}

function matchesStartDay(window: CompiledWindow, date: string, weekday: Weekday): boolean {
	if (window.dates) {
		return window.dates.has(date);
	}
	if (window.days) {
		return window.days.has(weekday);
	}
	return true;
}

function isRangeActive(window: CompiledWindow, range: TimeRange, local: LocalTime): boolean {
	const wraps = range.endMinute < range.startMinute;

	if (!wraps) {
		return (
			local.minuteOfDay >= range.startMinute &&
			local.minuteOfDay < range.endMinute &&
			matchesStartDay(window, local.date, local.weekday)
		);
	}

	if (local.minuteOfDay >= range.startMinute) {
		return matchesStartDay(window, local.date, local.weekday);
	}
	if (local.minuteOfDay < range.endMinute) {
		const weekdayIndex = WEEKDAYS.indexOf(local.weekday);
		const previousWeekday = WEEKDAYS[(weekdayIndex + 6) % 7] ?? local.weekday;
		return matchesStartDay(window, previousDate(local.date), previousWeekday);
	}
	return false;
}

function isWindowActive(window: CompiledWindow, local: LocalTime): boolean {
	for (const range of window.times) {
		if (isRangeActive(window, range, local)) {
			return true;
		}
	}
	return false;
}

function findActiveWindowInRule(rule: CompiledRule, local: LocalTime): CompiledWindow | undefined {
	for (const window of rule.windows) {
		if (isWindowActive(window, local)) {
			return window;
		}
	}
	return undefined;
}

function ruleMatchesModel(rule: CompiledRule, provider: string, model: string): boolean {
	return rule.provider === provider && (rule.models === "*" || rule.models.has(model));
}

export function findActiveWindow(
	config: CompiledConfig,
	provider: string,
	model: string,
	timestampMs: number,
): CompiledWindow | undefined {
	for (const rule of config.rules) {
		if (!ruleMatchesModel(rule, provider, model)) {
			continue;
		}
		const local = getLocalTime(timestampMs, rule.timezone);
		const window = findActiveWindowInRule(rule, local);
		if (window) {
			return window;
		}
	}
	return undefined;
}

export function isPeakTime(
	config: CompiledConfig,
	provider: string,
	model: string,
	timestampMs: number,
): boolean {
	let matchedRule = false;
	for (const rule of config.rules) {
		if (!ruleMatchesModel(rule, provider, model)) {
			continue;
		}
		matchedRule = true;
		const local = getLocalTime(timestampMs, rule.timezone);
		if (findActiveWindowInRule(rule, local)) {
			return false;
		}
	}
	return matchedRule;
}
