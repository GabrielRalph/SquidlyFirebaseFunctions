import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DEFAULT_LEASE_MS,
	DEFAULT_THREAD_ID,
	Thread,
	ThreadLockError,
} from "./threads.js";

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

describe("Thread ID validation and construction", () => {
	it("resolveId defaults undefined/null to 'default' and accepts valid IDs", () => {
		assert.equal(Thread.resolveId(undefined), DEFAULT_THREAD_ID);
		assert.equal(Thread.resolveId(null), DEFAULT_THREAD_ID);
		assert.equal(Thread.resolveId("board_1-A"), "board_1-A");
		assert.equal(Thread.resolveId("a".repeat(64)), "a".repeat(64));
	});

	it("isValidId and resolveId reject empty, overlong, whitespace, and path-traversal IDs", () => {
		const invalidIds = [
			"",
			"a".repeat(65),
			"has space",
			"../secret",
			"nested/path",
			"board.dot",
			123,
			{},
		];
		for (const bad of invalidIds) {
			assert.equal(Thread.isValidId(bad), false, `expected invalid: ${String(bad)}`);
			assert.throws(
				() => Thread.resolveId(bad),
				{
					name: "TypeError",
					message:
						"threadId must be 1-64 characters using only letters, numbers, '-' or '_'",
				},
			);
		}
	});

	it("constructor rejects missing or empty uid and initializes clean default state", () => {
		for (const badUid of [undefined, null, "", 42, {}]) {
			assert.throws(
				() => new Thread(badUid),
				{ name: "TypeError", message: "uid must be a non-empty string" },
			);
		}

		const thread = new Thread("user-1", undefined, {
			firestore: createFakeFirestore(),
		});
		assert.equal(thread.uid, "user-1");
		assert.equal(thread.id, "default");
		assert.deepEqual(thread.context, {
			requirements: { topic: null, rows: null, columns: null },
			board: null,
		});
		assert.deepEqual(thread.sdkHistory, []);
		assert.deepEqual(thread.messages, []);
		assert.equal(thread.outputBoard, null);
		assert.equal(thread.isRunning, false);
		assert.equal(thread.updatedAt, null);
		assert.equal(thread.isLocked, false);
	});
});

describe("Thread.get", () => {
	it("returns empty defaults for a missing document without writing to Firestore", async () => {
		const firestore = createFakeFirestore();
		const thread = new Thread("u1", "default", { firestore });

		const returned = await thread.get();

		assert.equal(returned, thread);
		assert.equal(firestore._store.has("users/u1/aacThreads/default"), false);
		assert.deepEqual(thread.context, {
			requirements: { topic: null, rows: null, columns: null },
			board: null,
		});
		assert.deepEqual(thread.sdkHistory, []);
		assert.deepEqual(thread.messages, []);
		assert.equal(thread.outputBoard, null);
		assert.equal(thread.isRunning, false);
		assert.equal(thread.updatedAt, null);
	});

	it("loads stored context, JSON fields, cloned messages, and active vs expired lock state", async () => {
		const firestore = createFakeFirestore();
		const storedMessages = [{ role: "user", content: "Hi", createdAt: 100 }];
		const storedHistory = [
			{ role: "user", content: "Hi" },
			{ type: "reasoning", content: [], summary: null },
		];
		const storedBoard = {
			id: "b1",
			format: "open-board-0.1",
			grid: { rows: 1, columns: 1, order: [["btn-1"]] },
		};
		firestore._store.set("users/u1/aacThreads/food", {
			context: {
				requirements: { topic: "food", rows: 1, columns: 1 },
				board: null,
			},
			historyJson: JSON.stringify(storedHistory),
			messages: storedMessages,
			outputBoardJson: JSON.stringify(storedBoard),
			updatedAt: 500,
			lock: { owner: "other", acquiredAt: 400, expiresAt: 1_000 },
		});

		const activeView = new Thread("u1", "food", {
			firestore,
			now: () => 999,
		});
		await activeView.get();

		assert.equal(activeView.isRunning, true);
		assert.equal(activeView.updatedAt, 500);
		assert.deepEqual(activeView.sdkHistory, storedHistory);
		assert.deepEqual(activeView.outputBoard, storedBoard);
		assert.deepEqual(activeView.messages, storedMessages);

		// Mutating loaded fields must not mutate stored Firestore snapshot
		activeView.messages.push({ role: "assistant", content: "Mutated", createdAt: 600 });
		activeView.context.requirements.topic = "mutated";

		const expiredView = new Thread("u1", "food", {
			firestore,
			now: () => 1_000,
		});
		await expiredView.get();
		assert.equal(expiredView.isRunning, false);
		assert.equal(expiredView.messages.length, 1);
		assert.equal(expiredView.context.requirements.topic, "food");
	});

	it("throws SyntaxError when stored historyJson or outputBoardJson is malformed", async () => {
		const firestore = createFakeFirestore();
		firestore._store.set("users/u1/aacThreads/broken", {
			historyJson: "{not-valid-json",
		});

		const thread = new Thread("u1", "broken", { firestore });
		await assert.rejects(() => thread.get(), SyntaxError);
	});
});

describe("Thread.lock and Thread.unlock", () => {
	it("acquires a lease, blocks concurrent lock until expiry, and releases only own lock", async () => {
		const firestore = createFakeFirestore();
		let currentTime = 10_000;
		const now = () => currentTime;

		const first = new Thread("u1", "default", { firestore, now });
		const owner1 = await first.lock();

		assert.equal(typeof owner1, "string");
		assert.equal(first.isLocked, true);
		assert.equal(first.isRunning, true);
		assert.deepEqual(firestore._store.get("users/u1/aacThreads/default").lock, {
			owner: owner1,
			acquiredAt: 10_000,
			expiresAt: 10_000 + DEFAULT_LEASE_MS,
		});

		const contender = new Thread("u1", "default", { firestore, now });
		await assert.rejects(
			() => contender.lock(),
			(err) =>
				err instanceof ThreadLockError &&
				err.message === "Another request is already running for this thread.",
		);
		assert.equal(contender.isLocked, false);

		// Unlocking an unlocked contender is a no-op and must not clear first's lock
		await contender.unlock();
		assert.equal(
			firestore._store.get("users/u1/aacThreads/default").lock.owner,
			owner1,
		);

		// Advance time to lease expiry -> contender can take over
		currentTime = 10_000 + DEFAULT_LEASE_MS;
		const owner2 = await contender.lock();
		assert.notEqual(owner2, owner1);

		// Stale first.unlock() must not clear contender's newer lock
		await first.unlock();
		assert.equal(first.isLocked, false);
		assert.equal(
			firestore._store.get("users/u1/aacThreads/default").lock.owner,
			owner2,
		);

		// Contender unlocks cleanly
		await contender.unlock();
		assert.equal(contender.isLocked, false);
		assert.equal(contender.isRunning, false);
		assert.equal(
			firestore._store.get("users/u1/aacThreads/default").lock,
			null,
		);
	});
});

describe("Thread.update", () => {
	it("rejects update when lock is not held without writing to Firestore", async () => {
		const firestore = createFakeFirestore();
		const thread = new Thread("u1", "default", { firestore });

		await assert.rejects(
			() => thread.update(),
			(err) =>
				err instanceof ThreadLockError &&
				err.message === "Cannot update thread without holding lock.",
		);
		assert.equal(firestore._store.has("users/u1/aacThreads/default"), false);
	});

	it("trims sdkHistory to the last 5 user turns while keeping full UI messages", async () => {
		const firestore = createFakeFirestore();
		const thread = new Thread("u1", "default", {
			firestore,
			now: () => 50_000,
		});
		await thread.lock();

		thread.context = {
			requirements: { topic: "animals", rows: 2, columns: null },
			board: null,
		};
		thread.sdkHistory = Array.from({ length: 7 }, (_, i) => [
			{ role: "user", content: `turn-${i + 1}` },
			{ role: "assistant", content: `reply-${i + 1}` },
		]).flat();
		thread.messages = Array.from({ length: 14 }, (_, i) => ({
			role: i % 2 === 0 ? "user" : "assistant",
			content: `msg-${i + 1}`,
			createdAt: 1_000 + i,
		}));
		thread.outputBoard = null;

		await thread.update();

		const saved = firestore._store.get("users/u1/aacThreads/default");
		const persistedHistory = JSON.parse(saved.historyJson);
		const userTurns = persistedHistory.filter((item) => item.role === "user");
		assert.deepEqual(
			userTurns.map((item) => item.content),
			["turn-3", "turn-4", "turn-5", "turn-6", "turn-7"],
		);
		assert.equal(thread.sdkHistory.length, persistedHistory.length);
		assert.equal(saved.messages.length, 14);
		assert.equal(saved.outputBoardJson, null);
		assert.equal(saved.updatedAt, 50_000);
		// Lock remains owned until unlock() is called
		assert.equal(typeof saved.lock?.owner, "string");

		await thread.unlock();
		assert.equal(firestore._store.get("users/u1/aacThreads/default").lock, null);
	});

	it("rejects stale-owner update after lease takeover and preserves newer owner state", async () => {
		const firestore = createFakeFirestore();
		let currentTime = 1_000;
		const now = () => currentTime;

		const stale = new Thread("u1", "default", {
			firestore,
			leaseMs: 500,
			now,
		});
		await stale.lock();

		// Lease expires; newer request locks, updates, and keeps running
		currentTime = 2_000;
		const newer = new Thread("u1", "default", {
			firestore,
			leaseMs: 5_000,
			now,
		});
		const newerOwner = await newer.lock();
		newer.context = {
			requirements: { topic: "newer-topic", rows: 3, columns: 3 },
			board: null,
		};
		await newer.update();

		stale.context = {
			requirements: { topic: "stale-overwrite", rows: 1, columns: 1 },
			board: null,
		};
		await assert.rejects(
			() => stale.update(),
			(err) =>
				err instanceof ThreadLockError &&
				err.message === "Thread lock expired before completion.",
		);
		assert.equal(stale.isLocked, false);

		const saved = firestore._store.get("users/u1/aacThreads/default");
		assert.equal(saved.context.requirements.topic, "newer-topic");
		assert.equal(saved.lock.owner, newerOwner);
	});
});
