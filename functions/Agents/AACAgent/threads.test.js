import assert from "node:assert/strict";
import { describe, it } from "node:test";

process.env.FIREBASE_CONFIG ??= JSON.stringify({
	projectId: "demo-squidly-2fe27",
	databaseURL: "https://demo-squidly-2fe27-default-rtdb.firebaseio.com",
	storageBucket: "demo-squidly-2fe27.appspot.com",
});

const { default: firebaseModule } = await import("../../firebase.js");
const {
	DEFAULT_LEASE_MS,
	DEFAULT_THREAD_ID,
	Thread,
	ThreadLockError,
	ThreadOwnershipError,
} = await import("./threads.js");

function assertValidFirestoreValue(value, path = "root") {
	if (value === undefined) {
		throw new Error(`Firestore does not allow undefined at ${path}`);
	}
	if (value === null || typeof value !== "object") {
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (Array.isArray(value[i])) {
				throw new Error(
					`Firestore does not allow nested arrays at ${path}[${i}]`,
				);
			}
			assertValidFirestoreValue(value[i], `${path}[${i}]`);
		}
		return;
	}
	for (const [key, entry] of Object.entries(value)) {
		assertValidFirestoreValue(entry, `${path}.${key}`);
	}
}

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
				assertValidFirestoreValue(data);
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

describe("Thread ID validation and construction", () => {
	it("resolveId defaults undefined/null to 'default' and accepts valid IDs", () => {
		assert.equal(Thread.resolveId(undefined), DEFAULT_THREAD_ID);
		assert.equal(Thread.resolveId(null), DEFAULT_THREAD_ID);
		assert.equal(Thread.resolveId("board_1-A"), "board_1-A");
		assert.equal(Thread.resolveId("a".repeat(64)), "a".repeat(64));
	});

	it("isValidId and resolveId reject empty, overlong, whitespace, and path-traversal IDs", () => {
		for (const bad of [
			"",
			"a".repeat(65),
			"has space",
			"../secret",
			"nested/path",
			"board.dot",
			123,
			{},
		]) {
			assert.equal(Thread.isValidId(bad), false);
			assert.throws(() => Thread.resolveId(bad), {
				name: "TypeError",
				message:
					"threadId must be 1-64 characters using only letters, numbers, '-' or '_'",
			});
		}
	});

	it("constructor takes only (uid, id) and rejects missing or empty uid", () => {
		assert.equal(Thread.length, 1);
		for (const badUid of [undefined, null, "", 42, {}]) {
			assert.throws(() => new Thread(badUid), {
				name: "TypeError",
				message: "uid must be a non-empty string",
			});
		}

		const thread = new Thread("user-1");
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
	it("returns empty defaults for a missing document without writing to Firestore", async (t) => {
		const store = attachFakeFirestore(t);
		const thread = new Thread("u1");

		const returned = await thread.get();

		assert.equal(returned, thread);
		assert.equal(store.has("aac-threads/u1-default"), false);
		assert.equal(thread.outputBoard, null);
		assert.equal(thread.isRunning, false);
	});

	it("loads stored context, JSON fields, cloned messages, and active vs expired lock state", async (t) => {
		const store = attachFakeFirestore(t);
		t.mock.timers.enable({ apis: ["Date"], now: 999 });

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
		store.set("aac-threads/u1-food", {
			uid: "u1",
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

		const activeView = new Thread("u1", "food");
		await activeView.get();

		assert.equal(activeView.isRunning, true);
		assert.equal(activeView.updatedAt, 500);
		assert.deepEqual(activeView.sdkHistory, storedHistory);
		assert.deepEqual(activeView.outputBoard, storedBoard);
		assert.deepEqual(activeView.messages, storedMessages);

		activeView.messages.push({ role: "assistant", content: "Mutated", createdAt: 600 });
		activeView.context.requirements.topic = "mutated";

		t.mock.timers.tick(1);
		const expiredView = new Thread("u1", "food");
		await expiredView.get();
		assert.equal(expiredView.isRunning, false);
		assert.equal(expiredView.messages.length, 1);
		assert.equal(expiredView.context.requirements.topic, "food");
	});

	it("throws SyntaxError on malformed historyJson or outputBoardJson without partial mutation", async (t) => {
		const store = attachFakeFirestore(t);
		store.set("aac-threads/u1-broken", {
			uid: "u1",
			context: { requirements: { topic: "food", rows: null, columns: null }, board: null },
			outputBoardJson: "{not-valid-json",
		});

		const thread = new Thread("u1", "broken");
		await assert.rejects(() => thread.get(), SyntaxError);
		assert.equal(thread.context.requirements.topic, null);
	});
});

describe("Thread ownership", () => {
	it("rejects get and lock when a colliding doc id belongs to another uid", async (t) => {
		const store = attachFakeFirestore(t);
		const victim = new Thread("alice", "work-notes");
		await victim.lock();
		await victim.unlock();
		assert.equal(store.get("aac-threads/alice-work-notes").uid, "alice");

		// uid "alice-work" + threadId "notes" maps to the same doc id.
		const attacker = new Thread("alice-work", "notes");
		await assert.rejects(() => attacker.get(), ThreadOwnershipError);
		await assert.rejects(() => attacker.lock(), ThreadOwnershipError);
		assert.equal(attacker.isLocked, false);
		assert.equal(store.get("aac-threads/alice-work-notes").uid, "alice");
	});

	it("rejects uids containing '/'", () => {
		assert.throws(() => new Thread("a/b", "default"), TypeError);
	});
});

describe("Thread.lock and Thread.unlock", () => {
	it("acquires a lease, blocks concurrent lock until expiry, and releases only own lock", async (t) => {
		const store = attachFakeFirestore(t);
		t.mock.timers.enable({ apis: ["Date"], now: 10_000 });

		const first = new Thread("u1", "default");
		const owner1 = await first.lock();

		assert.equal(first.isLocked, true);
		assert.equal(first.isRunning, true);
		assert.deepEqual(store.get("aac-threads/u1-default").lock, {
			owner: owner1,
			acquiredAt: 10_000,
			expiresAt: 10_000 + DEFAULT_LEASE_MS,
		});

		const contender = new Thread("u1", "default");
		await assert.rejects(
			() => contender.lock(),
			(err) =>
				err instanceof ThreadLockError &&
				err.message === "Another request is already running for this thread.",
		);

		await contender.unlock();
		assert.equal(store.get("aac-threads/u1-default").lock.owner, owner1);

		t.mock.timers.tick(DEFAULT_LEASE_MS);
		const owner2 = await contender.lock();
		assert.notEqual(owner2, owner1);

		await first.unlock();
		assert.equal(store.get("aac-threads/u1-default").lock.owner, owner2);

		await contender.unlock();
		assert.equal(contender.isLocked, false);
		assert.equal(contender.isRunning, false);
		assert.equal(store.get("aac-threads/u1-default").lock, null);
	});
});

describe("Thread.update", () => {
	it("rejects update before lock and after unlock", async (t) => {
		const store = attachFakeFirestore(t);
		const thread = new Thread("u1", "default");

		await assert.rejects(
			() => thread.update(),
			(err) =>
				err instanceof ThreadLockError &&
				err.message === "Cannot update thread without holding lock.",
		);
		assert.equal(store.has("aac-threads/u1-default"), false);

		await thread.lock();
		await thread.unlock();
		await assert.rejects(
			() => thread.update(),
			(err) =>
				err instanceof ThreadLockError &&
				err.message === "Cannot update thread without holding lock.",
		);
	});

	it("trims sdkHistory to the last 5 user turns while keeping full UI messages", async (t) => {
		const store = attachFakeFirestore(t);
		t.mock.timers.enable({ apis: ["Date"], now: 50_000 });

		const thread = new Thread("u1", "default");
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

		const saved = store.get("aac-threads/u1-default");
		const persistedHistory = JSON.parse(saved.historyJson);
		assert.deepEqual(
			persistedHistory
				.filter((item) => item.role === "user")
				.map((item) => item.content),
			["turn-3", "turn-4", "turn-5", "turn-6", "turn-7"],
		);
		assert.equal(saved.messages.length, 14);
		assert.equal(saved.outputBoardJson, null);
		assert.equal(saved.updatedAt, 50_000);
	});

	it("rejects stale-owner update after lease takeover and preserves newer owner state", async (t) => {
		const store = attachFakeFirestore(t);
		t.mock.timers.enable({ apis: ["Date"], now: 1_000 });

		const stale = new Thread("u1", "default");
		await stale.lock();

		t.mock.timers.tick(DEFAULT_LEASE_MS);
		const newer = new Thread("u1", "default");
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

		const saved = store.get("aac-threads/u1-default");
		assert.equal(saved.context.requirements.topic, "newer-topic");
		assert.equal(saved.lock.owner, newerOwner);
	});
});
