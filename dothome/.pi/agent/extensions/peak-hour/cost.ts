import type { CostRates, CostTier } from "./config";

export interface CostUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
}

export interface WindowCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export function calculateWindowCost(
	usage: CostUsage,
	rates: CostRates,
	tiers?: readonly CostTier[],
): WindowCost {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let selected: CostRates = rates;
	let matchedThreshold = -1;

	for (const tier of tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			selected = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}

	const longWrite = usage.cacheWrite1h ?? 0;
	const shortWrite = usage.cacheWrite - longWrite;
	const input = (selected.input / 1_000_000) * usage.input;
	const output = (selected.output / 1_000_000) * usage.output;
	const cacheRead = (selected.cacheRead / 1_000_000) * usage.cacheRead;
	const cacheWrite =
		(selected.cacheWrite * shortWrite + selected.input * 2 * longWrite) / 1_000_000;

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		total: input + output + cacheRead + cacheWrite,
	};
}
