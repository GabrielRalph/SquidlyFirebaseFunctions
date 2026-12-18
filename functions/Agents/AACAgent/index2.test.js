import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Runner } from "@openai/agents";

process.env.FIREBASE_CONFIG ??= JSON.stringify({
	projectId: "demo-squidly-2fe27",
	databaseURL: "https://demo-squidly-2fe27-default-rtdb.firebaseio.com",
	storageBucket: "demo-squidly-2fe27.appspot.com",
});

const { default: firebaseModule } = await import("../../firebase.js");
const { validateData } = await import("../../Shared/shared.js");
const { default: searchModule } = await import("../../Symbols/search.js");
const { updateBoardContext } = await import("./agent/tools.js");
const index2Exports = await import("./index2.js");
const { VALIDATORS, onInvokeAgent } = index2Exports;
const { DEFAULT_LEASE_MS, Thread } = await import("./threads.js");

function attachFakeFirestore(t) {
	const store = new Map();

	const makeDocRef = (path) => ({
		path,
		collection(subcollection) {
			return makeCollectionRef(`${path}/${subcollection}`);
		},
		async get() {
			const has = store.has(path);
			const data = has ? structuredClone(store.get(path)) : undefined;
			return {
				exists: has,
				data: () => (has ? structuredClone(data) : undefined),
			};
		},
		async set(data, options = {}) {
			const next = structuredClone(data);
			if (options.merge && store.has(path)) {
				store.set(path, { ...store.get(path), ...next });
			} else {
				store.set(path, next);
			}
		},
	});

	const makeCollectionRef = (path) => ({
		doc(id) {
			return makeDocRef(`${path}/${id}`);
		},
	});

	t.mock.method(firebaseModule.fstore, "collection", (name) =>
		makeCollectionRef(name),
	);
	t.mock.method(firebaseModule.fstore, "runTransaction", async (fn) => {
		const pendingWrites = [];
		const tx = {
			async get(docRef) {
				return docRef.get();
			},
			set(docRef, data, options = {}) {
				pendingWrites.push({ docRef, data: structuredClone(data), options });
			},
		};
		const result = await fn(tx);
		for (const write of pendingWrites) {
			await write.docRef.set(write.data, write.options);
		}
		return result;
	});

	return store;
}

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

function makeDraftBoard() {
	return {
		name: "Food",
		description_html: null,
		locale: "en",
		grid: { rows: 1, columns: 2 },
		buttons: [
			{
				label: "Apple",
				vocalization: "apple",
				image: { search_keyword: "apple" },
			},
			{
				label: "Milk",
				vocalization: "milk",
				image: { search_keyword: "milk" },
			},
		],
	};
}

describe("index2 exports and VALIDATORS", () => {
	it("exports only VALIDATORS and onInvokeAgent (no factory wrappers or onGetThread)", () => {
		assert.deepEqual(Object.keys(index2Exports).sort(), [
			"VALIDATORS",
			"onInvokeAgent",
		]);
	});

	it("validates auth, non-array data object, optional threadId, and non-empty message", async () => {
		for (const badReq of [
			undefined,
			null,
			"invalid",
			{},
			{ auth: null, data: { message: "hi" } },
			{ auth: { uid: "" }, data: { message: "hi" } },
			{ auth: { uid: 123 }, data: { message: "hi" } },
		]) {
			const errors = [];
			assert.equal(await validateData(badReq, VALIDATORS, errors), false);
			assert.deepEqual(errors, ["User not authenticated."]);
		}

		const auth = { uid: "u1" };
		for (const badData of [undefined, null, [], "str", 42]) {
			const errors = [];
			assert.equal(
				await validateData({ auth, data: badData }, VALIDATORS, errors),
				false,
			);
			assert.deepEqual(errors, ["No request data provided."]);
		}

		for (const badThreadId of ["", "../evil", "a/b", "has space", 123]) {
			const errors = [];
			assert.equal(
				await validateData(
					{ auth, data: { threadId: badThreadId, message: "hi" } },
					VALIDATORS,
					errors,
				),
				false,
			);
			assert.deepEqual(errors, [
				"threadId must be 1-64 characters using only letters, numbers, '-' or '_'.",
			]);
		}

		for (const badMsg of [undefined, null, "", "   \t\n ", 42]) {
			const errors = [];
			assert.equal(
				await validateData(
					{ auth, data: { message: badMsg } },
					VALIDATORS,
					errors,
				),
				false,
			);
			assert.deepEqual(errors, ["message must be a non-empty string."]);
		}

		const validErrors = [];
		assert.equal(
			await validateData(
				{ auth, data: { threadId: "board-1", message: "Make a food board" } },
				VALIDATORS,
				validErrors,
			),
			true,
		);
		assert.deepEqual(validErrors, []);
	});
});

describe("onInvokeAgent", () => {
	it("persists multi-turn state, isolates threads, trims historyJson to 5 user turns, and clears lock", async (t) => {
		const store = attachFakeFirestore(t);
		t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
		t.mock.method(searchModule, "textVectorSearch", async (keyword) => [
			{
				url: `https://cdn.example/${encodeURIComponent(keyword)}.png`,
				width: 128,
				height: 128,
				format: "png",
				licence: null,
			},
		]);

		let turnCounter = 0;
		t.mock.method(
			Runner.prototype,
			"run",
			async (_agent, inputItems, { context }) => {
				turnCounter += 1;
				t.mock.timers.tick(50);
				const lastUser = inputItems.at(-1).content;
				if (lastUser === "1x2 grid") {
					context.requirements = {
						topic: context.requirements.topic ?? "food",
						rows: 1,
						columns: 2,
					};
					context.board = makeDraftBoard();
				} else {
					context.requirements = {
						topic: lastUser,
						rows: null,
						columns: null,
					};
					context.board = null;
				}
				return {
					finalOutput: `reply-${turnCounter}`,
					newItems: [makeToolUpdatedItem()],
					runContext: { context },
					history: [
						...inputItems,
						{ role: "assistant", content: `reply-${turnCounter}` },
					],
				};
			},
		);

		for (let i = 1; i <= 5; i++) {
			const res = await onInvokeAgent.run({
				auth: { uid: "u1" },
				data: { message: `topic-${i}` },
			});
			assert.deepEqual(res.errors, []);
			assert.equal(res.threadId, "default");
			assert.equal(res.outputBoard, null);
		}

		const finalTurn = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { message: "1x2 grid" },
		});
		assert.deepEqual(finalTurn.errors, []);
		assert.equal(finalTurn.reply, "reply-6");
		assert.equal(finalTurn.outputBoard?.buttons.length, 2);

		const otherTurn = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { threadId: "drinks", message: "drinks" },
		});
		assert.deepEqual(otherTurn.errors, []);
		assert.equal(otherTurn.threadId, "drinks");

		const storedDefault = store.get("users/u1/aacThreads/default");
		assert.equal(storedDefault.lock, null);
		assert.equal(storedDefault.messages.length, 12);
		assert.equal(
			JSON.parse(storedDefault.historyJson).filter((i) => i.role === "user")
				.length,
			5,
		);
	});

	it("returns validation errors without locking or touching Firestore", async (t) => {
		const store = attachFakeFirestore(t);
		const runnerMock = t.mock.method(Runner.prototype, "run", async () => {
			throw new Error("must not run");
		});

		const res = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { message: "   " },
		});

		assert.deepEqual(res, {
			errors: ["message must be a non-empty string."],
			threadId: null,
			reply: null,
			outputBoard: null,
		});
		assert.equal(store.size, 0);
		assert.equal(runnerMock.mock.callCount(), 0);
	});

	it("surfaces active lock conflict and stale-owner expiry without releasing active owner's lock", async (t) => {
		const store = attachFakeFirestore(t);
		t.mock.timers.enable({ apis: ["Date"], now: 5_000 });

		const activeOwnerThread = new Thread("u1", "default");
		const activeOwner = await activeOwnerThread.lock();

		const blocked = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { message: "hello" },
		});
		assert.deepEqual(blocked, {
			errors: ["Another request is already running for this thread."],
			threadId: "default",
			reply: null,
			outputBoard: null,
		});
		assert.equal(
			store.get("users/u1/aacThreads/default").lock.owner,
			activeOwner,
		);

		await activeOwnerThread.unlock();
		let newerOwner = null;
		t.mock.method(Runner.prototype, "run", async (_a, _i, { context }) => {
			t.mock.timers.tick(DEFAULT_LEASE_MS);
			const newer = new Thread("u1", "default");
			newerOwner = await newer.lock();
			newer.context = {
				requirements: { topic: "newer", rows: null, columns: null },
				board: null,
			};
			await newer.update();

			context.requirements = { topic: "stale", rows: null, columns: null };
			context.board = null;
			return {
				finalOutput: "stale reply",
				newItems: [makeToolUpdatedItem()],
				runContext: { context },
				history: [],
			};
		});

		const expiredRes = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { message: "slow request" },
		});
		assert.deepEqual(expiredRes, {
			errors: ["Thread lock expired before completion."],
			threadId: "default",
			reply: null,
			outputBoard: null,
		});
		const stored = store.get("users/u1/aacThreads/default");
		assert.equal(stored.context.requirements.topic, "newer");
		assert.equal(stored.lock.owner, newerOwner);
	});

	it("sanitizes unexpected errors, logs details, always unlocks, and survives unlock errors", async (t) => {
		const store = attachFakeFirestore(t);
		const logged = [];
		t.mock.method(process.stderr, "write", (chunk) => {
			logged.push(String(chunk));
			return true;
		});
		t.mock.method(Runner.prototype, "run", async () => {
			throw new Error("secret-openai-api-key-leak");
		});

		const res = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { message: "hello" },
		});

		assert.deepEqual(res, {
			errors: ["Failed to process agent request."],
			threadId: "default",
			reply: null,
			outputBoard: null,
		});
		assert.ok(logged.some((entry) => entry.includes("AACAgent invokeAgent failed")));
		assert.equal(store.get("users/u1/aacThreads/default").lock, null);

		// Unlock failure inside finally logs without throwing
		t.mock.method(Thread.prototype, "unlock", async () => {
			throw new Error("transient-unlock-failure");
		});
		const resWithUnlockErr = await onInvokeAgent.run({
			auth: { uid: "u1" },
			data: { message: "hello" },
		});
		assert.deepEqual(resWithUnlockErr.errors, [
			"Failed to process agent request.",
		]);
		assert.ok(
			logged.some((entry) =>
				entry.includes("AACAgent failed to release thread lock"),
			),
		);
	});
});
