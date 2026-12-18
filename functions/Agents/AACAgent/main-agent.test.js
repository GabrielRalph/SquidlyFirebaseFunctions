import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { updateBoardContext } from "./agent/tools.js";
import { runAgent } from "./main-agent.js";
import { Thread } from "./threads.js";

function makeToolUpdatedItem() {
	return {
		type: "tool_call_output_item",
		executionStatus: "executed",
		rawItem: {
			type: "function_call_result",
			name: updateBoardContext.name,
		},
	};
}

function makeDraftBoard({ rows = 1, columns = 2 } = {}) {
	return {
		name: "Food Board",
		description_html: null,
		locale: "en",
		grid: { rows, columns },
		buttons: [
			{
				label: "Apple",
				vocalization: "apple",
				image: { search_keyword: "red apple" },
			},
			{
				label: "Water",
				vocalization: "water",
				image: { search_keyword: "glass of water" },
			},
		],
	};
}

describe("runAgent", () => {
	it("runs multi-turn conversation, resolves OpenBoard icons, and updates Thread state", async () => {
		const thread = new Thread("user-42", "default");
		const fakeAgent = { name: "FakeAACAgent" };
		const symbolCalls = [];
		const searchSymbols = async (keyword, uid) => {
			symbolCalls.push({ keyword, uid });
			return [
				{
					url: `https://cdn.example/${encodeURIComponent(keyword)}.png`,
					width: 256,
					height: 256,
					format: "png",
					licence: null,
				},
			];
		};

		let clock = 1_000;
		const now = () => {
			clock += 100;
			return clock;
		};

		// Turn 1: partial requirements (no board yet)
		const turn1 = await runAgent(fakeAgent, "  Make a food board  ", thread, {
			now,
			searchSymbols,
			run: async (agentArg, inputItems, { context }) => {
				assert.equal(agentArg, fakeAgent);
				assert.deepEqual(inputItems, [
					{ role: "user", content: "Make a food board" },
				]);
				context.requirements = { topic: "food", rows: null, columns: null };
				context.board = null;
				return {
					finalOutput: "  How many rows and columns would you like?  ",
					newItems: [makeToolUpdatedItem()],
					runContext: { context },
					history: [
						...inputItems,
						{ role: "assistant", content: "How many rows and columns would you like?" },
					],
				};
			},
		});

		assert.deepEqual(turn1, {
			reply: "How many rows and columns would you like?",
			outputBoard: null,
		});
		assert.equal(symbolCalls.length, 0);
		assert.deepEqual(thread.context.requirements, {
			topic: "food",
			rows: null,
			columns: null,
		});
		assert.equal(thread.outputBoard, null);
		assert.deepEqual(thread.messages, [
			{ role: "user", content: "Make a food board", createdAt: 1_100 },
			{
				role: "assistant",
				content: "How many rows and columns would you like?",
				createdAt: 1_200,
			},
		]);
		assert.equal(thread.updatedAt, 1_200);

		// Turn 2: complete requirements + draft board -> converted OpenBoard
		const turn2 = await runAgent(fakeAgent, "1 row by 2 columns", thread, {
			now,
			searchSymbols,
			run: async (_agentArg, inputItems, { context }) => {
				assert.equal(inputItems.length, 3);
				assert.deepEqual(inputItems[2], {
					role: "user",
					content: "1 row by 2 columns",
				});
				assert.equal(context.requirements.topic, "food");
				context.requirements = { topic: "food", rows: 1, columns: 2 };
				context.board = makeDraftBoard({ rows: 1, columns: 2 });
				return {
					finalOutput: "Here is your 1x2 food board!",
					newItems: [makeToolUpdatedItem()],
					runContext: { context },
					history: [
						...inputItems,
						{ role: "assistant", content: "Here is your 1x2 food board!" },
					],
				};
			},
		});

		assert.equal(turn2.reply, "Here is your 1x2 food board!");
		assert.ok(turn2.outputBoard);
		assert.equal(turn2.outputBoard.format, "open-board-0.1");
		assert.equal(turn2.outputBoard.buttons.length, 2);
		assert.equal(turn2.outputBoard.images.length, 2);
		assert.deepEqual(symbolCalls, [
			{ keyword: "red apple", uid: "user-42" },
			{ keyword: "glass of water", uid: "user-42" },
		]);
		assert.equal(thread.outputBoard, turn2.outputBoard);
		assert.equal(thread.messages.length, 4);
		assert.equal(thread.sdkHistory.length, 4);
		assert.equal(thread.updatedAt, 1_400);
	});

	it("rejects empty or whitespace-only newMessage without invoking run", async () => {
		const thread = new Thread("u1", "default");
		let runCalled = false;

		for (const bad of ["", "   \n\t  ", null, undefined, 123, {}]) {
			await assert.rejects(
				() =>
					runAgent({}, bad, thread, {
						run: async () => {
							runCalled = true;
							throw new Error("should not run");
						},
					}),
				{ name: "TypeError", message: "message must be a non-empty string" },
			);
		}
		assert.equal(runCalled, false);
	});

	it("rejects empty finalOutput, missing tool call, invalid context schema, or missing board on complete requirements", async () => {
		const thread = new Thread("u1", "default");

		await assert.rejects(
			() =>
				runAgent({}, "hello", thread, {
					run: async (_a, _i, { context }) => ({
						finalOutput: "   ",
						newItems: [makeToolUpdatedItem()],
						runContext: { context },
						history: [],
					}),
				}),
			{ message: "No final output" },
		);

		await assert.rejects(
			() =>
				runAgent({}, "hello", thread, {
					run: async (_a, _i, { context }) => ({
						finalOutput: "Reply without tool",
						newItems: [],
						runContext: { context },
						history: [],
					}),
				}),
			{ message: "Context was not updated in this run" },
		);

		// Complete requirements with board === null
		await assert.rejects(
			() =>
				runAgent({}, "hello", thread, {
					run: async (_a, _i, { context }) => {
						context.requirements = { topic: "food", rows: 2, columns: 2 };
						context.board = null;
						return {
							finalOutput: "Done",
							newItems: [makeToolUpdatedItem()],
							runContext: { context },
							history: [],
						};
					},
				}),
			{ message: "No board submitted for complete requirements" },
		);

		// Board grid dimensions mismatch requirements -> BoardContextSchema rejects
		await assert.rejects(() =>
			runAgent({}, "hello", thread, {
				run: async (_a, _i, { context }) => {
					context.requirements = { topic: "food", rows: 3, columns: 3 };
					context.board = makeDraftBoard({ rows: 1, columns: 2 });
					return {
						finalOutput: "Done",
						newItems: [makeToolUpdatedItem()],
						runContext: { context },
						history: [],
					};
				},
			}),
		);
	});

	it("leaves thread state completely untouched if run mutates context and later fails during conversion", async () => {
		const thread = new Thread("u1", "default");
		thread.context = {
			requirements: { topic: "original-topic", rows: null, columns: null },
			board: null,
		};
		thread.sdkHistory = [{ role: "user", content: "earlier" }];
		thread.messages = [{ role: "user", content: "earlier", createdAt: 100 }];
		thread.updatedAt = 100;

		await assert.rejects(
			() =>
				runAgent({}, "1x2 board", thread, {
					searchSymbols: async () => [],
					run: async (_a, _i, { context }) => {
						context.requirements = {
							topic: "mutated-in-flight",
							rows: 1,
							columns: 2,
						};
						context.board = makeDraftBoard({ rows: 1, columns: 2 });
						return {
							finalOutput: "Here is your board",
							newItems: [makeToolUpdatedItem()],
							runContext: { context },
							history: [
								{ role: "user", content: "earlier" },
								{ role: "user", content: "1x2 board" },
							],
						};
					},
				}),
			/No icon found for keyword/,
		);

		assert.deepEqual(thread.context, {
			requirements: { topic: "original-topic", rows: null, columns: null },
			board: null,
		});
		assert.deepEqual(thread.sdkHistory, [{ role: "user", content: "earlier" }]);
		assert.deepEqual(thread.messages, [
			{ role: "user", content: "earlier", createdAt: 100 },
		]);
		assert.equal(thread.outputBoard, null);
		assert.equal(thread.updatedAt, 100);
	});
});
