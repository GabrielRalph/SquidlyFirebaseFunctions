import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Runner } from "@openai/agents";

process.env.FIREBASE_CONFIG ??= JSON.stringify({
	projectId: "demo-squidly-2fe27",
	databaseURL: "https://demo-squidly-2fe27-default-rtdb.firebaseio.com",
	storageBucket: "demo-squidly-2fe27.appspot.com",
});

const { default: searchModule } = await import("../../Symbols/search.js");
const { updateBoardContext } = await import("./agent/tools.js");
const { runAgent } = await import("./main-agent.js");
const { Thread } = await import("./threads.js");
const {
	convertOpenBoard,
	DEFAULT_SYMBOL_SETS,
} = await import("./utils/openboard-converter.js");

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
	it("takes strictly (agent, newMessage, thread), resolves OpenBoard icons, and updates Thread state", async (t) => {
		assert.equal(runAgent.length, 3);
		t.mock.timers.enable({ apis: ["Date"], now: 1_000 });

		const thread = new Thread("user-42", "default");
		const fakeAgent = { name: "FakeAACAgent" };
		const symbolCalls = [];

		t.mock.method(
			searchModule,
			"textVectorSearch",
			async (keyword, sets, uid) => {
				symbolCalls.push({ keyword, sets, uid });
				return [
					{
						url: `https://cdn.example/${encodeURIComponent(keyword)}.png`,
						width: 256,
						height: 256,
						format: "png",
						licence: null,
					},
				];
			},
		);

		let turn = 0;
		t.mock.method(
			Runner.prototype,
			"run",
			async (agentArg, inputItems, { context }) => {
				turn += 1;
				assert.equal(agentArg, fakeAgent);
				t.mock.timers.tick(100);
				if (turn === 1) {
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
							{
								role: "assistant",
								content: "How many rows and columns would you like?",
							},
						],
					};
				}

				assert.equal(inputItems.length, 3);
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
		);

		const turn1 = await runAgent(fakeAgent, "  Make a food board  ", thread);
		assert.deepEqual(turn1, {
			reply: "How many rows and columns would you like?",
			outputBoard: null,
		});
		assert.equal(symbolCalls.length, 0);
		assert.deepEqual(thread.messages, [
			{ role: "user", content: "Make a food board", createdAt: 1_000 },
			{
				role: "assistant",
				content: "How many rows and columns would you like?",
				createdAt: 1_100,
			},
		]);

		t.mock.timers.tick(50);
		const turn2 = await runAgent(fakeAgent, "1 row by 2 columns", thread);
		assert.equal(turn2.reply, "Here is your 1x2 food board!");
		assert.equal(turn2.outputBoard?.format, "open-board-0.1");
		assert.equal(turn2.outputBoard?.buttons.length, 2);
		assert.deepEqual(symbolCalls, [
			{ keyword: "red apple", sets: DEFAULT_SYMBOL_SETS, uid: "user-42" },
			{ keyword: "glass of water", sets: DEFAULT_SYMBOL_SETS, uid: "user-42" },
		]);
		assert.equal(thread.outputBoard, turn2.outputBoard);
		assert.equal(thread.messages.length, 4);
		assert.equal(thread.updatedAt, 1_250);
	});

	it("rejects empty or whitespace-only newMessage without invoking Runner", async (t) => {
		const thread = new Thread("u1", "default");
		const runnerMock = t.mock.method(Runner.prototype, "run", async () => {
			throw new Error("should not run");
		});

		for (const bad of ["", "   \n\t  ", null, undefined, 123, {}]) {
			await assert.rejects(() => runAgent({}, bad, thread), {
				name: "TypeError",
				message: "message must be a non-empty string",
			});
		}
		assert.equal(runnerMock.mock.callCount(), 0);
	});

	it("rejects empty finalOutput, missing tool call, invalid context schema, or missing board on complete requirements", async (t) => {
		const thread = new Thread("u1", "default");
		let handler;
		t.mock.method(Runner.prototype, "run", (...args) => handler(...args));

		handler = async (_a, _i, { context }) => ({
			finalOutput: "   ",
			newItems: [makeToolUpdatedItem()],
			runContext: { context },
			history: [],
		});
		await assert.rejects(() => runAgent({}, "hello", thread), {
			message: "No final output",
		});

		handler = async (_a, _i, { context }) => ({
			finalOutput: "Reply without tool",
			newItems: [],
			runContext: { context },
			history: [],
		});
		await assert.rejects(() => runAgent({}, "hello", thread), {
			message: "Context was not updated in this run",
		});

		handler = async (_a, _i, { context }) => {
			context.requirements = { topic: "food", rows: 2, columns: 2 };
			context.board = null;
			return {
				finalOutput: "Done",
				newItems: [makeToolUpdatedItem()],
				runContext: { context },
				history: [],
			};
		};
		await assert.rejects(() => runAgent({}, "hello", thread), {
			message: "No board submitted for complete requirements",
		});

		handler = async (_a, _i, { context }) => {
			context.requirements = { topic: "food", rows: 3, columns: 3 };
			context.board = makeDraftBoard({ rows: 1, columns: 2 });
			return {
				finalOutput: "Done",
				newItems: [makeToolUpdatedItem()],
				runContext: { context },
				history: [],
			};
		};
		await assert.rejects(() => runAgent({}, "hello", thread));
	});

	it("leaves thread state completely untouched if run mutates context and later fails during conversion", async (t) => {
		const thread = new Thread("u1", "default");
		thread.context = {
			requirements: { topic: "original-topic", rows: null, columns: null },
			board: null,
		};
		thread.sdkHistory = [{ role: "user", content: "earlier" }];
		thread.messages = [{ role: "user", content: "earlier", createdAt: 100 }];
		thread.updatedAt = 100;

		t.mock.method(searchModule, "textVectorSearch", async () => []);
		t.mock.method(Runner.prototype, "run", async (_a, _i, { context }) => {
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
		});

		await assert.rejects(
			() => runAgent({}, "1x2 board", thread),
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

describe("convertOpenBoard", () => {
	it("resolves icon metadata, deduplicates normalized keywords, and suffixes duplicate button image IDs", async () => {
		assert.deepEqual(DEFAULT_SYMBOL_SETS, [
			"ARASAAC",
			"MULBERRY",
			"JELLOW",
			"PUBLIC",
			"PRIVATE",
		]);

		const calls = [];
		const searchSymbols = async (keyword, uid) => {
			calls.push({ keyword, uid });
			return [
				{ url: "   " },
				{
					url: "https://storage.example/water.svg",
					width: 512,
					height: 512,
					format: "svg",
					licence: { type: "cc-by" },
				},
			];
		};

		const board = await convertOpenBoard(
			{
				name: "Drinks",
				description_html: null,
				locale: "en",
				grid: { rows: 1, columns: 2 },
				buttons: [
					{ label: "Water", image: { search_keyword: "Glass of water" } },
					{ label: "Water", image: { search_keyword: "  glass of water  " } },
				],
			},
			{ searchSymbols, uid: "user-7" },
		);

		assert.deepEqual(calls, [{ keyword: "Glass of water", uid: "user-7" }]);
		assert.notEqual(board.buttons[0].image_id, board.buttons[1].image_id);
		assert.equal(board.images[0].content_type, "image/svg+xml");
		assert.deepEqual(board.images[0].license, { type: "cc-by" });
	});

	it("rejects when searchSymbols is missing or returns no valid icon URL", async () => {
		const draft = makeDraftBoard({ rows: 1, columns: 2 });
		await assert.rejects(
			() => convertOpenBoard(draft, { searchSymbols: async () => [], uid: "u1" }),
			/No icon found/i,
		);
		await assert.rejects(() => convertOpenBoard(draft, { uid: "u1" }), TypeError);
	});
});
