import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpsError } from "firebase-functions/https";
import { updateBoardContext } from "./agent/tools.js";
import {
	acquireThreadLock,
	createGetThread,
	createInvokeAgent,
	DEFAULT_LEASE_MS,
	DEFAULT_THREAD_ID,
	getThreadRef,
	parseUserMessage,
	readThreadDoc,
	releaseThreadLock,
	requireAuthUid,
	resolveThreadId,
} from "./main.js";
import {
	convertOpenBoard,
	DEFAULT_SYMBOL_SETS,
} from "./utils/openboard-converter.js";

function createFakeSearchSymbols() {
	return async (keyword) => [
		{
			url: `https://storage.example/${encodeURIComponent(keyword)}.png`,
			width: 512,
			height: 512,
			format: "png",
			licence: null,
		},
	];
}

function assertEveryButtonHasIconUrl(outputBoard) {
	assert.ok(outputBoard, "expected outputBoard");
	assert.ok(
		Array.isArray(outputBoard.buttons) && outputBoard.buttons.length > 0,
		"expected non-empty buttons array",
	);
	assert.ok(Array.isArray(outputBoard.images), "expected images array");
	const imagesById = new Map(outputBoard.images.map((img) => [img.id, img]));
	for (const button of outputBoard.buttons) {
		assert.ok(
			typeof button.image_id === "string" && button.image_id.length > 0,
			`button "${button.label}" is missing image_id`,
		);
		const img = imagesById.get(button.image_id);
		assert.ok(img, `button "${button.label}" references missing image "${button.image_id}"`);
		assert.ok(
			typeof img.url === "string" &&
				img.url.trim().length > 0 &&
				!img.url.startsWith("/images/"),
			`button "${button.label}" is missing a resolved icon url (got ${JSON.stringify(img.url)})`,
		);
	}
}

function assertValidFirestoreValue(value, path = "root") {
	if (value === undefined) {
		throw new Error(`Firestore does not allow undefined at ${path}`);
	}
	if (value === null || typeof value !== "object") {
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			if (Array.isArray(item)) {
				throw new Error(
					`Firestore does not allow nested arrays at ${path}[${i}]`,
				);
			}
			assertValidFirestoreValue(item, `${path}[${i}]`);
		}
		return;
	}
	for (const [key, entry] of Object.entries(value)) {
		assertValidFirestoreValue(entry, `${path}.${key}`);
	}
}

export function createFakeFirestore() {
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
			assertValidFirestoreValue(data);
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
			if (typeof id !== "string" || id.length === 0 || id.includes("/")) {
				throw new Error(`Invalid Firestore doc id: ${String(id)}`);
			}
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
					assertValidFirestoreValue(data);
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

describe("Task 1: validation, Firestore read, and fail-fast lock helpers", () => {
	it("requireAuthUid returns uid and rejects missing/empty auth", () => {
		assert.equal(requireAuthUid({ uid: "user-123" }), "user-123");

		for (const bad of [null, undefined, {}, { uid: "" }, { uid: 42 }]) {
			assert.throws(
				() => requireAuthUid(bad),
				(err) => err instanceof HttpsError && err.code === "unauthenticated",
			);
		}
	});

	it("resolveThreadId defaults to 'default' and blocks invalid or traversal IDs", () => {
		assert.equal(DEFAULT_THREAD_ID, "default");
		assert.equal(resolveThreadId(undefined), "default");
		assert.equal(resolveThreadId(null), "default");
		assert.equal(resolveThreadId("default"), "default");
		assert.equal(resolveThreadId("abc_123-XYZ"), "abc_123-XYZ");
		assert.equal(
			resolveThreadId("550e8400-e29b-41d4-a716-446655440000"),
			"550e8400-e29b-41d4-a716-446655440000",
		);

		for (const bad of [
			"",
			" ",
			"../other",
			"a/b",
			"a.b",
			"x".repeat(65),
			123,
			{},
		]) {
			assert.throws(
				() => resolveThreadId(bad),
				(err) => err instanceof HttpsError && err.code === "invalid-argument",
			);
		}
	});

	it("parseUserMessage trims non-empty strings and rejects empty or non-string payloads", () => {
		assert.deepEqual(parseUserMessage("  hello world  "), {
			role: "user",
			content: "hello world",
		});

		for (const bad of [
			"",
			"   ",
			null,
			undefined,
			123,
			[{ type: "input_text", text: "hi" }],
		]) {
			assert.throws(
				() => parseUserMessage(bad),
				(err) => err instanceof HttpsError && err.code === "invalid-argument",
			);
		}
	});

	it("acquireThreadLock and releaseThreadLock enforce fail-fast leases and owner-checked unlock", async () => {
		const firestore = createFakeFirestore();
		const threadRef = getThreadRef(firestore, "u1", "default");
		const t0 = 1_000_000;

		const owner1 = await acquireThreadLock(firestore, threadRef, { now: t0 });
		assert.equal(typeof owner1, "string");
		assert.ok(owner1.length > 0);
		assert.deepEqual(firestore._store.get(threadRef.path).lock, {
			owner: owner1,
			acquiredAt: t0,
			expiresAt: t0 + DEFAULT_LEASE_MS,
		});

		// Active lease blocks concurrent caller
		await assert.rejects(
			() => acquireThreadLock(firestore, threadRef, { now: t0 + 1000 }),
			(err) => err instanceof HttpsError && err.code === "aborted",
		);

		// Expired lease allows takeover
		const tExpired = t0 + DEFAULT_LEASE_MS;
		const owner2 = await acquireThreadLock(firestore, threadRef, {
			now: tExpired,
		});
		assert.notEqual(owner2, owner1);

		// Old owner cannot clear new owner's lock
		await releaseThreadLock(firestore, threadRef, owner1);
		assert.equal(firestore._store.get(threadRef.path).lock.owner, owner2);

		// Matching owner clears lock
		await releaseThreadLock(firestore, threadRef, owner2);
		assert.equal(firestore._store.get(threadRef.path).lock, null);
	});

	it("readThreadDoc returns empty defaults for missing doc without creating it", async () => {
		const firestore = createFakeFirestore();
		const threadRef = getThreadRef(firestore, "u1", "default");

		const state = await readThreadDoc(threadRef, { now: 5000 });
		assert.deepEqual(state, {
			context: {
				requirements: { topic: null, rows: null, columns: null },
				board: null,
			},
			sdkHistory: [],
			messages: [],
			outputBoard: null,
			isRunning: false,
			updatedAt: null,
		});
		assert.equal(firestore._store.has(threadRef.path), false);
	});
});

const makeExecutedToolItem = () => ({
	type: "tool_call_output_item",
	executionStatus: "executed",
	rawItem: {
		type: "function_call_result",
		name: updateBoardContext.name,
	},
});

const sampleDraftBoard = () => ({
	grid: { rows: 1, columns: 2 },
	name: "Food",
	description_html: null,
	locale: "en",
	buttons: [
		{
			font_size: "medium",
			label: "Eat",
			image: { search_keyword: "person eating food" },
			actions: ["&Eat"],
			action: null,
			bold: false,
			label_at_bottom: false,
			italic: false,
			background_color: null,
			border_color: null,
			text_color: null,
			feature_color: null,
			vocalization: null,
			top: null,
			left: null,
		},
		{
			font_size: "medium",
			label: "Drink",
			image: { search_keyword: "glass of water" },
			actions: ["&Drink"],
			action: null,
			bold: false,
			label_at_bottom: false,
			italic: false,
			background_color: null,
			border_color: null,
			text_color: null,
			feature_color: null,
			vocalization: null,
			top: null,
			left: null,
		},
	],
});

describe("Task 2: createInvokeAgent", () => {
	it("persists to 'default' thread in Firestore and preserves reasoning.content=[] and nulls across turns", async () => {
		const firestore = createFakeFirestore();
		let tick = 10_000;
		const seenInputs = [];
		const seenContexts = [];

		const runAgent = async (_agent, messages, { context }) => {
			seenInputs.push(structuredClone(messages));
			seenContexts.push(structuredClone(context));
			const nextContext =
				seenInputs.length === 1
					? {
							requirements: { topic: "Food", rows: null, columns: null },
							board: null,
						}
					: {
							requirements: { topic: "Food", rows: 1, columns: 2 },
							board: sampleDraftBoard(),
						};
			Object.assign(context, nextContext);
			return {
				finalOutput:
					seenInputs.length === 1
						? "How many rows and columns?"
						: "Created your 1x2 Food board.",
				newItems: [makeExecutedToolItem()],
				runContext: { context },
				history: [
					...messages,
					{
						type: "reasoning",
						id: undefined,
						content: [],
						providerData: { status: undefined },
					},
					{
						type: "message",
						role: "assistant",
						status: "completed",
						content: [
							{
								type: "output_text",
								text:
									seenInputs.length === 1
										? "How many rows and columns?"
										: "Created your 1x2 Food board.",
							},
						],
					},
				],
			};
		};

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent,
			agent: {},
			convertBoard: convertOpenBoard,
			searchSymbols: createFakeSearchSymbols(),
			now: () => (tick += 100),
			logError: () => {},
		});

		const turn1 = await invokeAgent({
			auth: { uid: "u1" },
			data: { message: "Food board" },
		});
		assert.equal(turn1.threadId, "default");
		assert.equal(turn1.reply, "How many rows and columns?");
		assert.equal(turn1.outputBoard, null);

		const turn2 = await invokeAgent({
			auth: { uid: "u1" },
			data: { message: "1x2" },
		});
		assert.equal(turn2.threadId, "default");
		assert.equal(turn2.reply, "Created your 1x2 Food board.");
		assert.ok(turn2.outputBoard);
		assert.equal(turn2.outputBoard.format, "open-board-0.1");
		assert.equal(turn2.outputBoard.grid.order.length, 1);
		assert.equal(turn2.outputBoard.grid.order[0].length, 2);
		assertEveryButtonHasIconUrl(turn2.outputBoard);

		// Turn 2 received intact nulls in context and empty array in reasoning.content
		assert.deepEqual(seenContexts[1], {
			requirements: { topic: "Food", rows: null, columns: null },
			board: null,
		});
		const replayedReasoning = seenInputs[1].find((i) => i.type === "reasoning");
		assert.deepEqual(replayedReasoning.content, []);

		// Stored doc holds outputBoardJson (no raw 2D array) and cleared lock
		const stored = firestore._store.get("users/u1/aacThreads/default");
		assert.equal(stored.lock, null);
		assert.equal(typeof stored.outputBoardJson, "string");
		assert.deepEqual(JSON.parse(stored.outputBoardJson), turn2.outputBoard);
		assert.equal(stored.messages.length, 4);
		assert.equal(stored.messages[0].role, "user");
		assert.equal(stored.messages[0].content, "Food board");
		assert.equal(stored.messages[3].role, "assistant");
		assert.equal(stored.messages[3].content, "Created your 1x2 Food board.");
	});

	it("isolates state by threadId", async () => {
		const firestore = createFakeFirestore();
		const runAgent = async (_agent, messages, { context }) => {
			Object.assign(context, {
				requirements: {
					topic: messages.at(-1).content,
					rows: null,
					columns: null,
				},
				board: null,
			});
			return {
				finalOutput: `Ack: ${messages.at(-1).content}`,
				newItems: [makeExecutedToolItem()],
				runContext: { context },
				history: [...messages],
			};
		};
		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent,
			agent: {},
			now: () => 5000,
			logError: () => {},
		});

		const resA = await invokeAgent({
			auth: { uid: "u1" },
			data: { threadId: "board-a", message: "Animals" },
		});
		const resB = await invokeAgent({
			auth: { uid: "u1" },
			data: { threadId: "board-b", message: "Colors" },
		});

		assert.equal(resA.threadId, "board-a");
		assert.equal(resB.threadId, "board-b");
		assert.equal(
			firestore._store.get("users/u1/aacThreads/board-a").context.requirements
				.topic,
			"Animals",
		);
		assert.equal(
			firestore._store.get("users/u1/aacThreads/board-b").context.requirements
				.topic,
			"Colors",
		);
		assert.equal(firestore._store.has("users/u1/aacThreads/default"), false);
	});

	it("rejects invalid message before locking, enforces active lock, and releases lock on agent error without corrupting state", async () => {
		const firestore = createFakeFirestore();
		let calls = 0;
		const logged = [];

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent: async () => {
				calls++;
				throw new Error("OpenAI failure");
			},
			agent: {},
			now: () => 20_000,
			logError: (...args) => logged.push(args),
		});

		// Invalid message does not touch lock or agent
		await assert.rejects(
			() => invokeAgent({ auth: { uid: "u1" }, data: { message: "   " } }),
			(err) => err instanceof HttpsError && err.code === "invalid-argument",
		);
		assert.equal(calls, 0);
		assert.equal(firestore._store.has("users/u1/aacThreads/default"), false);

		// Seed existing state, then fail inside runAgent -> state preserved, lock released, error logged & wrapped
		const threadRef = getThreadRef(firestore, "u1", "default");
		await threadRef.set({
			context: {
				requirements: { topic: "Saved", rows: null, columns: null },
				board: null,
			},
			historyJson: JSON.stringify([{ role: "user", content: "old" }]),
			messages: [{ role: "user", content: "old", createdAt: 1 }],
			outputBoardJson: null,
			updatedAt: 1,
		});

		await assert.rejects(
			() => invokeAgent({ auth: { uid: "u1" }, data: { message: "fail now" } }),
			(err) => err instanceof HttpsError && err.code === "internal",
		);
		assert.equal(calls, 1);
		assert.equal(logged.length, 1);
		const afterFail = firestore._store.get(threadRef.path);
		assert.equal(afterFail.lock, null);
		assert.equal(afterFail.context.requirements.topic, "Saved");
		assert.equal(afterFail.messages.length, 1);

		// Active lock blocks concurrent invocation without calling runAgent
		await acquireThreadLock(firestore, threadRef, { now: 20_000 });
		await assert.rejects(
			() =>
				invokeAgent({ auth: { uid: "u1" }, data: { message: "concurrent" } }),
			(err) => err instanceof HttpsError && err.code === "aborted",
		);
		assert.equal(calls, 1);
	});

	it("keeps last 5 user turns in historyJson while preserving full UI messages", async () => {
		const firestore = createFakeFirestore();
		let tick = 1000;
		const runAgent = async (_agent, messages, { context }) => {
			Object.assign(context, {
				requirements: { topic: "Food", rows: null, columns: null },
				board: null,
			});
			return {
				finalOutput: `Reply ${messages.at(-1).content}`,
				newItems: [makeExecutedToolItem()],
				runContext: { context },
				history: [
					...messages,
					{
						type: "message",
						role: "assistant",
						status: "completed",
						content: [
							{ type: "output_text", text: `Reply ${messages.at(-1).content}` },
						],
					},
				],
			};
		};

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent,
			agent: {},
			now: () => (tick += 10),
			logError: () => {},
		});

		for (let i = 1; i <= 6; i++) {
			await invokeAgent({
				auth: { uid: "u1" },
				data: { message: `turn-${i}` },
			});
		}

		const stored = firestore._store.get("users/u1/aacThreads/default");
		const sdkHistory = JSON.parse(stored.historyJson);
		const userTurnsInSdk = sdkHistory.filter((item) => item.role === "user");
		assert.equal(userTurnsInSdk.length, 5);
		assert.equal(userTurnsInSdk[0].content, "turn-2");
		assert.equal(userTurnsInSdk[4].content, "turn-6");

		assert.equal(stored.messages.length, 12);
		assert.equal(stored.messages[0].content, "turn-1");
		assert.equal(stored.messages[11].content, "Reply turn-6");
	});

	it("releases lock and preserves saved state when symbol search finds no icon for a button", async () => {
		const firestore = createFakeFirestore();
		const logged = [];
		const threadRef = getThreadRef(firestore, "u1", "default");
		await threadRef.set({
			context: {
				requirements: { topic: "Saved", rows: null, columns: null },
				board: null,
			},
			historyJson: JSON.stringify([{ role: "user", content: "old" }]),
			messages: [{ role: "user", content: "old", createdAt: 1 }],
			outputBoardJson: null,
			updatedAt: 1,
		});

		const runAgent = async (_agent, messages, { context }) => {
			Object.assign(context, {
				requirements: { topic: "Food", rows: 1, columns: 2 },
				board: sampleDraftBoard(),
			});
			return {
				finalOutput: "Created your board.",
				newItems: [makeExecutedToolItem()],
				runContext: { context },
				history: [...messages],
			};
		};

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent,
			agent: {},
			convertBoard: convertOpenBoard,
			searchSymbols: async () => [],
			now: () => 5000,
			logError: (...args) => logged.push(args),
		});

		await assert.rejects(
			() => invokeAgent({ auth: { uid: "u1" }, data: { message: "1x2" } }),
			(err) => err instanceof HttpsError && err.code === "internal",
		);

		assert.equal(logged.length, 1);
		assert.match(logged[0][1]?.message ?? "", /No icon found/);
		const stored = firestore._store.get(threadRef.path);
		assert.equal(stored.lock, null);
		assert.equal(stored.context.requirements.topic, "Saved");
		assert.equal(stored.outputBoardJson, null);
		assert.equal(stored.messages.length, 1);
	});
});

describe("Task 3: createGetThread", () => {
	it("rejects unauthenticated requests and invalid threadId", async () => {
		const firestore = createFakeFirestore();
		const getThread = createGetThread({ firestore, logError: () => {} });

		await assert.rejects(
			() => getThread({ auth: null, data: {} }),
			(err) => err instanceof HttpsError && err.code === "unauthenticated",
		);
		await assert.rejects(
			() => getThread({ auth: { uid: "u1" }, data: { threadId: "../bad" } }),
			(err) => err instanceof HttpsError && err.code === "invalid-argument",
		);
	});

	it("returns clean empty defaults for a non-existent default thread without creating a doc", async () => {
		const firestore = createFakeFirestore();
		const getThread = createGetThread({
			firestore,
			now: () => 50_000,
			logError: () => {},
		});

		const res = await getThread({ auth: { uid: "u1" }, data: {} });
		assert.deepEqual(res, {
			threadId: "default",
			requirements: { topic: null, rows: null, columns: null },
			outputBoard: null,
			messages: [],
			isRunning: false,
			updatedAt: null,
		});
		assert.equal(firestore._store.has("users/u1/aacThreads/default"), false);
	});

	it("returns saved messages, requirements, stable outputBoard IDs, and live isRunning status", async () => {
		const firestore = createFakeFirestore();
		let currentNow = 100_000;
		const runAgent = async (_agent, messages, { context }) => {
			Object.assign(context, {
				requirements: { topic: "Food", rows: 1, columns: 2 },
				board: sampleDraftBoard(),
			});
			return {
				finalOutput: "Board ready.",
				newItems: [makeExecutedToolItem()],
				runContext: { context },
				history: [...messages],
			};
		};

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent,
			agent: {},
			convertBoard: convertOpenBoard,
			searchSymbols: createFakeSearchSymbols(),
			now: () => (currentNow += 50),
			logError: () => {},
		});
		const getThread = createGetThread({
			firestore,
			now: () => currentNow,
			logError: () => {},
		});

		const invoked = await invokeAgent({
			auth: { uid: "u1" },
			data: { message: "Make a 1x2 Food board" },
		});

		const read1 = await getThread({ auth: { uid: "u1" }, data: {} });
		const read2 = await getThread({ auth: { uid: "u1" }, data: {} });

		assert.equal(read1.threadId, "default");
		assert.deepEqual(read1.requirements, {
			topic: "Food",
			rows: 1,
			columns: 2,
		});
		assert.deepEqual(read1.outputBoard, invoked.outputBoard);
		assertEveryButtonHasIconUrl(read1.outputBoard);
		// Board and button IDs stay identical across repeated reads
		assert.deepEqual(read2.outputBoard, read1.outputBoard);
		assert.equal(read1.messages.length, 2);
		assert.equal(read1.messages[0].content, "Make a 1x2 Food board");
		assert.equal(read1.messages[1].content, "Board ready.");
		assert.equal(read1.isRunning, false);
		assert.equal(typeof read1.updatedAt, "number");

		// Active lock shows isRunning: true; expired lock shows isRunning: false
		const threadRef = getThreadRef(firestore, "u1", "default");
		await acquireThreadLock(firestore, threadRef, {
			leaseMs: 5000,
			now: currentNow,
		});
		const whileLocked = await getThread({ auth: { uid: "u1" }, data: {} });
		assert.equal(whileLocked.isRunning, true);

		currentNow += 5000;
		const afterExpiry = await getThread({ auth: { uid: "u1" }, data: {} });
		assert.equal(afterExpiry.isRunning, false);
	});
});

describe("Final review fixes: atomic owner-checked commit and lock-acquire error wrapping", () => {
	it("rejects stale-owner commit with aborted and preserves newer owner state and lock", async () => {
		const firestore = createFakeFirestore();
		const threadRef = getThreadRef(firestore, "u1", "default");
		let runCount = 0;

		const runAgent = async (_agent, messages, { context }) => {
			runCount++;
			// Simulate lease expiring mid-run and a second caller taking over + saving newer state
			await threadRef.set(
				{
					context: {
						requirements: { topic: "NewerOwner", rows: null, columns: null },
						board: null,
					},
					messages: [{ role: "user", content: "newer", createdAt: 200 }],
					lock: { owner: "newer-owner", acquiredAt: 200, expiresAt: 500_000 },
				},
				{ merge: true },
			);
			Object.assign(context, {
				requirements: { topic: "StaleOwner", rows: null, columns: null },
				board: null,
			});
			return {
				finalOutput: "Stale reply",
				newItems: [makeExecutedToolItem()],
				runContext: { context },
				history: [...messages],
			};
		};

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent,
			agent: {},
			now: () => 100,
			logError: () => {},
		});

		await assert.rejects(
			() =>
				invokeAgent({ auth: { uid: "u1" }, data: { message: "stale msg" } }),
			(err) => err instanceof HttpsError && err.code === "aborted",
		);
		assert.equal(runCount, 1);

		const stored = firestore._store.get(threadRef.path);
		assert.equal(stored.context.requirements.topic, "NewerOwner");
		assert.equal(stored.lock.owner, "newer-owner");
		assert.equal(stored.messages.length, 1);
	});

	it("commits state and clears lock atomically in one transaction on success", async () => {
		const baseFirestore = createFakeFirestore();
		let txCount = 0;
		let directSetCount = 0;
		const wrapDocRef = (docRef) => ({
			...docRef,
			collection: (name) => wrapCollectionRef(docRef.collection(name)),
			async set(...args) {
				directSetCount++;
				return docRef.set(...args);
			},
			_raw: docRef,
		});
		const wrapCollectionRef = (colRef) => ({
			doc: (id) => wrapDocRef(colRef.doc(id)),
		});
		const firestore = {
			collection: (name) => wrapCollectionRef(baseFirestore.collection(name)),
			async runTransaction(fn) {
				txCount++;
				return baseFirestore.runTransaction((tx) =>
					fn({
						get: (ref) => tx.get(ref._raw ?? ref),
						set: (ref, data, opts) => tx.set(ref._raw ?? ref, data, opts),
					}),
				);
			},
		};

		const invokeAgent = createInvokeAgent({
			firestore,
			runAgent: async (_agent, messages, { context }) => {
				Object.assign(context, {
					requirements: { topic: "Food", rows: null, columns: null },
					board: null,
				});
				return {
					finalOutput: "Need size.",
					newItems: [makeExecutedToolItem()],
					runContext: { context },
					history: [...messages],
				};
			},
			agent: {},
			now: () => 1000,
			logError: () => {},
		});

		await invokeAgent({ auth: { uid: "u1" }, data: { message: "Food" } });
		// Exactly 2 transactions (acquire + atomic commit-and-unlock) and 0 non-transactional writes
		assert.equal(directSetCount, 0);
		assert.equal(txCount, 2);
		assert.equal(
			baseFirestore._store.get("users/u1/aacThreads/default").lock,
			null,
		);
	});

	it("logs and wraps unexpected Firestore errors from acquireThreadLock in HttpsError('internal')", async () => {
		const logged = [];
		let txAttempts = 0;
		const failingFirestore = {
			collection: () => ({
				doc: () => ({
					collection: () => ({
						doc: () => ({ path: "users/u1/aacThreads/default" }),
					}),
				}),
			}),
			async runTransaction() {
				txAttempts++;
				throw new Error("Firestore UNAVAILABLE");
			},
		};

		const invokeAgent = createInvokeAgent({
			firestore: failingFirestore,
			runAgent: async () => {
				throw new Error("should not run");
			},
			agent: {},
			now: () => 1000,
			logError: (...args) => logged.push(args),
		});

		await assert.rejects(
			() => invokeAgent({ auth: { uid: "u1" }, data: { message: "hi" } }),
			(err) => err instanceof HttpsError && err.code === "internal",
		);
		assert.equal(txAttempts, 1);
		assert.equal(logged.length, 1);
	});
});

describe("Symbol search: convertOpenBoard", () => {
	const makeDraft = (buttons) => ({
		name: "Food",
		description_html: null,
		locale: "en",
		grid: { rows: 1, columns: buttons.length },
		buttons: buttons.map(({ label, search_keyword }) => ({
			label,
			font_size: "medium",
			image: { search_keyword },
			actions: [`&${label}`],
			action: null,
			bold: false,
			label_at_bottom: false,
			italic: false,
			background_color: null,
			border_color: null,
			text_color: null,
			feature_color: null,
			vocalization: null,
			top: null,
			left: null,
		})),
	});

	it("exports the default symbol sets and resolves real icon URLs and metadata for every button", async () => {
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
			if (keyword === "glass of water") {
				return [
					{
						url: "https://storage.example/water.png",
						width: 512,
						height: 512,
						format: "png",
						licence: { type: "cc-by" },
					},
				];
			}
			if (keyword === "red apple") {
				return [
					{
						url: "https://storage.example/apple.svg",
						width: 256,
						height: 256,
						format: "svg",
						licence: null,
					},
				];
			}
			return [];
		};

		const board = await convertOpenBoard(
			makeDraft([
				{ label: "Water", search_keyword: "glass of water" },
				{ label: "Apple", search_keyword: "red apple" },
			]),
			{ searchSymbols, uid: "user-42" },
		);

		assertEveryButtonHasIconUrl(board);
		assert.deepEqual(calls, [
			{ keyword: "glass of water", uid: "user-42" },
			{ keyword: "red apple", uid: "user-42" },
		]);
		assert.equal(board.images[0].url, "https://storage.example/water.png");
		assert.equal(board.images[0].width, 512);
		assert.equal(board.images[0].height, 512);
		assert.equal(board.images[0].content_type, "image/png");
		assert.deepEqual(board.images[0].license, { type: "cc-by" });
		assert.equal(board.images[0].search_keyword, "glass of water");

		assert.equal(board.images[1].url, "https://storage.example/apple.svg");
		assert.equal(board.images[1].content_type, "image/svg+xml");
		assert.equal("license" in board.images[1], false);
	});

	it("skips results without valid url and deduplicates normalized keywords", async () => {
		const calls = [];
		const searchSymbols = async (keyword, uid) => {
			calls.push({ keyword, uid });
			return [
				{ url: "   " },
				{ url: "https://storage.example/water.webp", format: "webp" },
			];
		};

		const board = await convertOpenBoard(
			makeDraft([
				{ label: "Water", search_keyword: "Glass of water" },
				{ label: "Water", search_keyword: "  glass of water  " },
			]),
			{ searchSymbols, uid: "user-7" },
		);

		assertEveryButtonHasIconUrl(board);
		assert.deepEqual(calls, [{ keyword: "Glass of water", uid: "user-7" }]);
		assert.notEqual(board.buttons[0].image_id, board.buttons[1].image_id);
		assert.equal(board.images[0].url, "https://storage.example/water.webp");
		assert.equal(board.images[0].content_type, "image/webp");
		assert.equal(board.images[1].url, "https://storage.example/water.webp");
	});

	it("rejects when no valid icon url is found or searchSymbols is missing", async () => {
		const draft = makeDraft([
			{ label: "Water", search_keyword: "glass of water" },
		]);

		await assert.rejects(
			() => convertOpenBoard(draft, { searchSymbols: async () => [], uid: "u1" }),
			/No icon found.*glass of water/i,
		);
		await assert.rejects(
			() => convertOpenBoard(draft, { searchSymbols: async () => [{}], uid: "u1" }),
			/No icon found.*glass of water/i,
		);
		await assert.rejects(() => convertOpenBoard(draft, { uid: "u1" }), TypeError);
	});
});
