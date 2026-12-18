import { run } from "@openai/agents";
import searchModule from "../../Symbols/search.js";
import { updateBoardContext } from "./agent/tools.js";
import { BoardContextSchema } from "./schema/context.js";
import {
	convertOpenBoard,
	DEFAULT_SYMBOL_SETS,
} from "./utils/openboard-converter.js";
import { agent } from "./agent/agent.js";

function hasBoardContextUpdate(newItems) {
	return (
		Array.isArray(newItems) &&
		newItems.some(
			(item) =>
				item?.type === "tool_call_output_item" &&
				item?.executionStatus === "executed" &&
				item?.rawItem?.type === "function_call_result" &&
				item?.rawItem?.name === updateBoardContext.name &&
				typeof item?.output !== "string",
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
 * @param {string} newMessage
 * @param {import("./threads.js").Thread} thread
 * @returns {Promise<{ reply: string, outputBoard: object | null }>}
 */
export async function runAgent(newMessage, thread) {
	if (typeof newMessage !== "string" || newMessage.trim().length === 0) {
		throw new TypeError("message must be a non-empty string");
	}

	const trimmedMessage = newMessage.trim();
	const startedAt = Date.now();
	const context = structuredClone(thread.context);
	const updatedMessages = [
		...thread.sdkHistory,
		{ role: "user", content: trimmedMessage },
	];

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
			: await convertOpenBoard(board, {
					searchSymbols: (keyword, uid) =>
						searchModule.textVectorSearch(keyword, DEFAULT_SYMBOL_SETS, uid),
					uid: thread.uid,
				});

	const finishedAt = Date.now();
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
