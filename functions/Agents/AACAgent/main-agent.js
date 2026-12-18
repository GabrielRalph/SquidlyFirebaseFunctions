import { run as runDefault } from "@openai/agents";
import { updateBoardContext } from "./agent/tools.js";
import { BoardContextSchema } from "./schema/context.js";
import {
	convertOpenBoard,
	DEFAULT_SYMBOL_SETS,
} from "./utils/openboard-converter.js";

async function defaultSearchSymbols(keyword, uid) {
	const { textVectorSearch } = await import("../../Symbols/search.js");
	return textVectorSearch(keyword, DEFAULT_SYMBOL_SETS, uid);
}

function hasBoardContextUpdate(newItems) {
	return (
		Array.isArray(newItems) &&
		newItems.some(
			(item) =>
				item?.type === "tool_call_output_item" &&
				item?.executionStatus === "executed" &&
				item?.rawItem?.type === "function_call_result" &&
				item?.rawItem?.name === updateBoardContext.name,
		)
	);
}

function parseValidatedContext(runContext) {
	const updatedContext = BoardContextSchema.parse(runContext?.context);
	const { topic, rows, columns } = updatedContext.requirements;
	const complete = topic !== null && rows !== null && columns !== null;
	if (complete && updatedContext.board === null) {
		throw new Error("No board submitted for complete requirements");
	}
	return updatedContext;
}

/**
 * Execute one AAC agent turn against a Thread instance.
 * Mutates `thread` in memory only after all tool, schema, and icon conversion checks succeed.
 *
 * @param {import("@openai/agents").Agent} agent
 * @param {string} newMessage
 * @param {import("./threads.js").Thread} thread
 * @param {{
 *   run?: typeof runDefault,
 *   convertBoard?: typeof convertOpenBoard,
 *   searchSymbols?: (keyword: string, uid: string) => Promise<Array<object>>,
 *   now?: () => number,
 * }} [options]
 * @returns {Promise<{ reply: string, outputBoard: object | null }>}
 */
export async function runAgent(
	agent,
	newMessage,
	thread,
	{
		run = runDefault,
		convertBoard = convertOpenBoard,
		searchSymbols,
		now = Date.now,
	} = {},
) {
	if (typeof newMessage !== "string" || newMessage.trim().length === 0) {
		throw new TypeError("message must be a non-empty string");
	}

	const trimmedMessage = newMessage.trim();
	const startedAt = now();
	const userMessage = { role: "user", content: trimmedMessage };
	const context = structuredClone(thread.context);
	const updatedMessages = [...thread.sdkHistory, userMessage];

	const result = await run(agent, updatedMessages, { context });
	const reply = result.finalOutput?.trim();
	if (!reply) {
		throw new Error("No final output");
	}

	if (!hasBoardContextUpdate(result.newItems)) {
		throw new Error("Context was not updated in this run");
	}

	const updatedContext = parseValidatedContext(result.runContext);
	const { board } = updatedContext;

	const outputBoard =
		board === null
			? null
			: await convertBoard(board, {
					searchSymbols: searchSymbols ?? defaultSearchSymbols,
					uid: thread.uid,
				});

	const finishedAt = now();
	thread.context = updatedContext;
	thread.sdkHistory = result.history;
	thread.outputBoard = outputBoard;
	thread.messages = [
		...thread.messages,
		{ role: "user", content: trimmedMessage, createdAt: startedAt },
		{ role: "assistant", content: reply, createdAt: finishedAt },
	];
	thread.updatedAt = finishedAt;

	return { reply, outputBoard };
}
