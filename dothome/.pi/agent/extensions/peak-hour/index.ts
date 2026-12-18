import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { type CompiledConfig, parseConfigText } from "./config";
import { calculateWindowCost } from "./cost";
import { findActiveWindow, isPeakTime } from "./schedule";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = resolve(EXTENSION_DIR, "..", "..", "peak-hour.json");
const EMPTY_CONFIG_TEXT = `${JSON.stringify({ rules: [] }, null, 2)}\n`;
const STATUS_KEY = "peak-hour";
const PEAK_STATUS = "! peak hour";

function writeStderr(line: string): void {
	writeSync(2, `${line}\n`);
}

function getErrorCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function createSampleConfig(): void {
	try {
		mkdirSync(dirname(CONFIG_PATH), { recursive: true });
		writeFileSync(CONFIG_PATH, EMPTY_CONFIG_TEXT, { encoding: "utf8", flag: "wx" });
	} catch (error) {
		if (getErrorCode(error) !== "EEXIST") {
			writeStderr(`peak-hour: warning: could not create sample config at ${CONFIG_PATH}: ${formatError(error)}`);
		}
	}
}

function loadConfig(): CompiledConfig | undefined {
	let raw: string;
	try {
		raw = readFileSync(CONFIG_PATH, "utf8");
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") {
			createSampleConfig();
			return undefined;
		}
		writeStderr(`peak-hour: could not read config at ${CONFIG_PATH}: ${formatError(error)}`);
		process.exit(1);
	}

	try {
		return parseConfigText(raw);
	} catch (error) {
		writeStderr(`peak-hour: invalid config at ${CONFIG_PATH}: ${formatError(error)}`);
		process.exit(1);
	}
}

export default function (pi: ExtensionAPI): void {
	const config = loadConfig();
	if (!config || config.rules.length === 0) {
		return;
	}

	let statusCtx: ExtensionContext | undefined;
	let statusTimer: ReturnType<typeof setTimeout> | undefined;

	const updateStatus = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) {
			return;
		}
		const model = ctx.model;
		const peak = model ? isPeakTime(config, model.provider, model.id, Date.now()) : false;
		ctx.ui.setStatus(STATUS_KEY, peak ? ctx.ui.theme.fg("warning", PEAK_STATUS) : undefined);
	};

	const scheduleStatusUpdate = (): void => {
		if (statusTimer !== undefined) {
			clearTimeout(statusTimer);
		}
		const delay = 60_000 - (Date.now() % 60_000) + 100;
		statusTimer = setTimeout(() => {
			statusTimer = undefined;
			if (!statusCtx) {
				return;
			}
			updateStatus(statusCtx);
			scheduleStatusUpdate();
		}, delay);
	};

	pi.on("session_start", async (_event, ctx) => {
		statusCtx = ctx;
		if (!ctx.hasUI) {
			return;
		}
		updateStatus(ctx);
		scheduleStatusUpdate();
	});

	pi.on("model_select", async (_event, ctx) => {
		statusCtx = ctx;
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (statusTimer !== undefined) {
			clearTimeout(statusTimer);
			statusTimer = undefined;
		}
		statusCtx = undefined;
		if (ctx.hasUI) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	});

	pi.on("message_end", async (event) => {
		const message = event.message;
		if (message.role !== "assistant") {
			return;
		}

		const window = findActiveWindow(config, message.provider, message.model, message.timestamp);
		if (!window) {
			return;
		}

		const cost = calculateWindowCost(message.usage, window.rates, window.tiers);
		return {
			message: {
				...message,
				usage: {
					...message.usage,
					cost,
				},
			},
		};
	});
}
