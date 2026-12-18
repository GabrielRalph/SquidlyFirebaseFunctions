import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { updateBoardContext } from "./agent/tools.js";
import { Thread, ThreadLockError } from "./threads.js";

process.env.FIREBASE_CONFIG ??= JSON.stringify({
	projectId: "demo-squidly-2fe27",
	databaseURL: "https://demo-squidly-2fe27-default-rtdb.firebaseio.com",
	storageBucket: "demo-squidly-2fe27.appspot.com",
});

const { validateData } = await import("../../Shared/shared.js");
const {
	GET_THREAD_VALIDATORS,
	INVOKE_AGENT_VALIDATORS,
	createGetThreadHandler,
	createInvokeAgentHandler,
	onGetThread,
	onInvokeAgent,
} = await import("./index2.js");

function createFakeFirestore() {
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

	return {
		_store: store,
		collection(name) {
			return makeCollectionRef(name);
		},
		async runTransaction(fn) {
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
		},
	};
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

function createFakeSearchSymbols() {
	return async (keyword) => [
		{
			url: `https://cdn.example/${encodeURIComponent(keyword)}.png`,
			width: 128,
			height: 128,
			format: "png",
			licence: null,
		},
	];
}

describe("INVOKE_AGENT_VALIDATORS and GET_THREAD_VALIDATORS", () => {
	it("rejects missing req, missing auth, or invalid auth.uid across both validator lists", async () => {
		for (const badReq of [
			undefined,
			null,
			"invalid",
			{},
			{ auth: null, data: { message: "hi" } },
			{ auth: {}, data: { message: "hi" } },
			{ auth: { uid: "" }, data: { message: "hi" } },
			{ auth: { uid: 123 }, data: { message: "hi" } },
		]) {
			const invokeErrors = [];
			const invokeValid = await validateData(
				badReq,
				INVOKE_AGENT_VALIDATORS,
				invokeErrors,
			);
			assert.equal(invokeValid, false);
			assert.deepEqual(invokeErrors, ["User not authenticated."]);

			const getErrors = [];
			const getValid = await validateData(
				badReq,
				GET_THREAD_VALIDATORS,
				getErrors,
			);
			assert.equal(getValid, false);
			assert.deepEqual(getErrors, ["User not authenticated."]);
		}
	});

	it("validates data shape (including rejecting arrays), optional threadId, and message", async () => {
		const auth = { uid: "u1" };

		// INVOKE_AGENT_VALIDATORS requires non-null, non-array data object
		for (const badData of [undefined, null, [], "str", 42]) {
			const errors = [];
			const ok = await validateData(
				{ auth, data: badData },
				INVOKE_AGENT_VALIDATORS,
				errors,
			);
			assert.equal(ok, false);
			assert.deepEqual(errors, ["No request data provided."]);
		}

		// GET_THREAD_VALIDATORS allows undefined, null, or {} data, but rejects arrays/primitives
		for (const allowedData of [undefined, null, {}, { threadId: null }, { threadId: "valid_1" }]) {
			const errors = [];
			const ok = await validateData(
				{ auth, data: allowedData },
				GET_THREAD_VALIDATORS,
				errors,
			);
			assert.equal(ok, true);
			assert.deepEqual(errors, []);
		}

		for (const badGetData of [[], "str", 99]) {
			const errors = [];
			const ok = await validateData(
				{ auth, data: badGetData },
				GET_THREAD_VALIDATORS,
				errors,
			);
			assert.equal(ok, false);
			assert.deepEqual(errors, ["Invalid request data."]);
		}

		// Invalid threadId rejected by both
		for (const badThreadId of ["", "../evil", "a/b", "has space", 123]) {
			const invokeErrors = [];
			assert.equal(
				await validateData(
					{ auth, data: { threadId: badThreadId, message: "hi" } },
					INVOKE_AGENT_VALIDATORS,
					invokeErrors,
				),
				false,
			);
			assert.deepEqual(invokeErrors, [
				"threadId must be 1-64 characters using only letters, numbers, '-' or '_'.",
			]);

			const getErrors = [];
			assert.equal(
				await validateData(
					{ auth, data: { threadId: badThreadId } },
					GET_THREAD_VALIDATORS,
					getErrors,
				),
				false,
			);
			assert.deepEqual(getErrors, [
				"threadId must be 1-64 characters using only letters, numbers, '-' or '_'.",
			]);
		}

		// Missing or whitespace-only message rejected by INVOKE_AGENT_VALIDATORS
		for (const badMsg of [undefined, null, "", "   \t\n ", 42]) {
			const errors = [];
			assert.equal(
				await validateData(
					{ auth, data: { message: badMsg } },
					INVOKE_AGENT_VALIDATORS,
					errors,
				),
				false,
			);
			assert.deepEqual(errors, ["message must be a non-empty string."]);
		}

		// Valid invoke payload passes
		const validErrors = [];
		assert.equal(
			await validateData(
				{ auth, data: { threadId: "board-1", message: "Make a food board" } },
				INVOKE_AGENT_VALIDATORS,
				validErrors,
			),
			true,
		);
		assert.deepEqual(validErrors, []);
	});
});

describe("createInvokeAgentHandler and createGetThreadHandler", () => {
	it("persists multi-turn state, isolates threads, trims historyJson to 5 user turns, and loads via getThread", async () => {
		const firestore = createFakeFirestore();
		let clock = 10_000;
		const now = () => {
			clock += 50;
			return clock;
		};

		let turnCounter = 0;
		const invoke = createInvokeAgentHandler({
			firestore,
			now,
			searchSymbols: createFakeSearchSymbols(),
			run: async (_agent, inputItems, { context }) => {
				turnCounter += 1;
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
		});
		const getThread = createGetThreadHandler({ firestore, now });

		// Missing default thread returns clean empty defaults without creating doc
		const initial = await getThread({ auth: { uid: "u1" } });
		assert.deepEqual(initial, {
			errors: [],
			threadId: "default",
			requirements: { topic: null, rows: null, columns: null },
			outputBoard: null,
			messages: [],
			isRunning: false,
			updatedAt: null,
		});
		assert.equal(firestore._store.has("users/u1/aacThreads/default"), false);

		// Run 6 turns on default thread (last turn generates board)
		for (let i = 1; i <= 5; i++) {
			const res = await invoke({
				auth: { uid: "u1" },
				data: { message: `topic-${i}` },
			});
			assert.deepEqual(res.errors, []);
			assert.equal(res.threadId, "default");
			assert.equal(res.outputBoard, null);
		}
		const finalTurn = await invoke({
			auth: { uid: "u1" },
			data: { message: "1x2 grid" },
		});
		assert.deepEqual(finalTurn.errors, []);
		assert.equal(finalTurn.reply, "reply-6");
		assert.equal(finalTurn.outputBoard?.buttons.length, 2);

		// Isolated second thread does not affect default thread
		const otherTurn = await invoke({
			auth: { uid: "u1" },
			data: { threadId: "drinks", message: "drinks" },
		});
		assert.deepEqual(otherTurn.errors, []);
		assert.equal(otherTurn.threadId, "drinks");

		// Stored default thread trimmed SDK history to 5 user turns, kept all 12 UI messages, and cleared lock
		const storedDefault = firestore._store.get("users/u1/aacThreads/default");
		assert.equal(storedDefault.lock, null);
		const storedHistory = JSON.parse(storedDefault.historyJson);
		assert.equal(
			storedHistory.filter((item) => item.role === "user").length,
			5,
		);

		const loadedDefault = await getThread({
			auth: { uid: "u1" },
			data: {},
		});
		assert.deepEqual(loadedDefault.errors, []);
		assert.equal(loadedDefault.messages.length, 12);
		assert.equal(loadedDefault.isRunning, false);
		assert.deepEqual(loadedDefault.requirements, {
			topic: "topic-5",
			rows: 1,
			columns: 2,
		});
		assert.equal(loadedDefault.outputBoard?.id, finalTurn.outputBoard.id);
	});

	it("returns validation errors without locking or touching Firestore", async () => {
		const firestore = createFakeFirestore();
		const invoke = createInvokeAgentHandler({
			firestore,
			run: async () => {
				throw new Error("must not run");
			},
		});

		const res = await invoke({
			auth: { uid: "u1" },
			data: { message: "   " },
		});

		assert.deepEqual(res, {
			errors: ["message must be a non-empty string."],
			threadId: null,
			reply: null,
			outputBoard: null,
		});
		assert.equal(firestore._store.size, 0);
	});

	it("surfaces active lock conflict and stale-owner expiry without releasing active owner's lock", async () => {
		const firestore = createFakeFirestore();
		let currentTime = 5_000;
		const now = () => currentTime;

		// Pre-lock the thread as another active request
		const activeOwnerThread = new Thread("u1", "default", {
			firestore,
			leaseMs: 1_000,
			now,
		});
		const activeOwner = await activeOwnerThread.lock();

		const invoke = createInvokeAgentHandler({
			firestore,
			leaseMs: 1_000,
			now,
			run: async () => {
				throw new Error("must not run while locked");
			},
		});

		const blocked = await invoke({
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
			firestore._store.get("users/u1/aacThreads/default").lock.owner,
			activeOwner,
		);

		// Release initial lock; now simulate lease expiry mid-run where a newer owner takes over
		await activeOwnerThread.unlock();
		let newerOwner = null;
		const slowInvoke = createInvokeAgentHandler({
			firestore,
			leaseMs: 500,
			now,
			run: async (_agent, _items, { context }) => {
				currentTime = 7_000;
				const newer = new Thread("u1", "default", {
					firestore,
					leaseMs: 5_000,
					now,
				});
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
			},
		});

		const expiredRes = await slowInvoke({
			auth: { uid: "u1" },
			data: { message: "slow request" },
		});
		assert.deepEqual(expiredRes, {
			errors: ["Thread lock expired before completion."],
			threadId: "default",
			reply: null,
			outputBoard: null,
		});
		const stored = firestore._store.get("users/u1/aacThreads/default");
		assert.equal(stored.context.requirements.topic, "newer");
		assert.equal(stored.lock.owner, newerOwner);
	});

	it("sanitizes unexpected agent/storage errors, logs details, and always releases acquired lock", async () => {
		const firestore = createFakeFirestore();
		const logged = [];
		const logError = (msg, err) => logged.push({ msg, err });

		const invoke = createInvokeAgentHandler({
			firestore,
			logError,
			run: async () => {
				throw new Error("secret-openai-api-key-leak");
			},
		});

		const res = await invoke({
			auth: { uid: "u1" },
			data: { message: "hello" },
		});

		assert.deepEqual(res, {
			errors: ["Failed to process agent request."],
			threadId: "default",
			reply: null,
			outputBoard: null,
		});
		assert.equal(logged.length, 1);
		assert.equal(logged[0].msg, "AACAgent invokeAgent failed");
		assert.equal(firestore._store.get("users/u1/aacThreads/default").lock, null);

		// Corrupted JSON in getThread is also sanitized and logged
		firestore._store.set("users/u1/aacThreads/corrupt", {
			historyJson: "{broken-json",
		});
		const getThread = createGetThreadHandler({ firestore, logError });
		const getRes = await getThread({
			auth: { uid: "u1" },
			data: { threadId: "corrupt" },
		});
		assert.deepEqual(getRes, {
			errors: ["Failed to load thread."],
			threadId: "corrupt",
			requirements: null,
			outputBoard: null,
			messages: [],
			isRunning: false,
			updatedAt: null,
		});
		assert.equal(logged.length, 2);
		assert.equal(logged[1].msg, "AACAgent getThread failed");
	});

	it("logs unlock failure inside finally without masking the primary response", async () => {
		const logged = [];
		const invoke = createInvokeAgentHandler({
			logError: (msg, err) => logged.push({ msg, err }),
			createThread: (uid, id) => ({
				uid,
				id: id ?? "default",
				context: {
					requirements: { topic: null, rows: null, columns: null },
					board: null,
				},
				sdkHistory: [],
				messages: [],
				outputBoard: null,
				async lock() {},
				async get() {},
				async update() {},
				async unlock() {
					throw new Error("transient-unlock-failure");
				},
			}),
			runAgent: async (_agent, _msg, thread) => {
				thread.context.requirements.topic = "food";
				return { reply: "Saved!", outputBoard: null };
			},
		});

		const res = await invoke({
			auth: { uid: "u1" },
			data: { message: "food" },
		});

		assert.deepEqual(res, {
			errors: [],
			threadId: "default",
			reply: "Saved!",
			outputBoard: null,
		});
		assert.equal(logged.length, 1);
		assert.equal(logged[0].msg, "AACAgent failed to release thread lock");

		// Also check ThreadLockError from custom thread is surfaced cleanly even when unlock throws
		const lockConflictInvoke = createInvokeAgentHandler({
			logError: (msg, err) => logged.push({ msg, err }),
			createThread: (uid, id) => ({
				uid,
				id: id ?? "default",
				async lock() {
					throw new ThreadLockError(
						"Another request is already running for this thread.",
					);
				},
				async unlock() {
					throw new Error("unlock-after-failed-lock");
				},
			}),
		});
		const conflictRes = await lockConflictInvoke({
			auth: { uid: "u1" },
			data: { message: "food" },
		});
		assert.deepEqual(conflictRes.errors, [
			"Another request is already running for this thread.",
		]);
		assert.equal(logged.length, 2);
	});

	it("exports onInvokeAgent and onGetThread CloudFunctions returning { errors } on unauthenticated calls", async () => {
		const invokeRes = await onInvokeAgent.run({ data: { message: "hi" } });
		assert.deepEqual(invokeRes, {
			errors: ["User not authenticated."],
			threadId: null,
			reply: null,
			outputBoard: null,
		});

		const getRes = await onGetThread.run({});
		assert.deepEqual(getRes, {
			errors: ["User not authenticated."],
			threadId: null,
			requirements: null,
			outputBoard: null,
			messages: [],
			isRunning: false,
			updatedAt: null,
		});
	});
});
