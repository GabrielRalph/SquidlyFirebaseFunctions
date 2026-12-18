import { randomUUID } from "node:crypto";

export const DEFAULT_THREAD_ID = "default";
export const DEFAULT_LEASE_MS = 190_000;
export const THREAD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const MAX_RETAINED_USER_TURNS = 5;

const createDefaultContext = () => ({
	requirements: { topic: null, rows: null, columns: null },
	board: null,
});

function parseJsonField(raw, fallback) {
	if (typeof raw !== "string" || raw.length === 0) {
		return fallback;
	}
	return JSON.parse(raw);
}

function trimSdkHistory(history) {
	const items = Array.isArray(history) ? history : [];
	const turnStarts = items.flatMap((item, index) =>
		item?.role === "user" ? [index] : [],
	);
	const start =
		turnStarts.at(-MAX_RETAINED_USER_TURNS) ?? turnStarts[0] ?? items.length;
	return items.slice(start);
}

export class ThreadLockError extends Error {
	constructor(message) {
		super(message);
		this.name = "ThreadLockError";
	}
}

export class Thread {
	#firestore;
	#leaseMs;
	#now;
	#lockOwner = null;

	static isValidId(rawId) {
		return typeof rawId === "string" && THREAD_ID_PATTERN.test(rawId);
	}

	static resolveId(rawId) {
		if (rawId === undefined || rawId === null) {
			return DEFAULT_THREAD_ID;
		}
		if (!Thread.isValidId(rawId)) {
			throw new TypeError(
				"threadId must be 1-64 characters using only letters, numbers, '-' or '_'",
			);
		}
		return rawId;
	}

	constructor(
		uid,
		id = DEFAULT_THREAD_ID,
		{ firestore = null, leaseMs = DEFAULT_LEASE_MS, now = Date.now } = {},
	) {
		if (typeof uid !== "string" || uid.length === 0) {
			throw new TypeError("uid must be a non-empty string");
		}
		this.uid = uid;
		this.id = Thread.resolveId(id);
		this.context = createDefaultContext();
		this.sdkHistory = [];
		this.messages = [];
		this.outputBoard = null;
		this.isRunning = false;
		this.updatedAt = null;

		this.#firestore = firestore;
		this.#leaseMs = leaseMs;
		this.#now = now;
	}

	get isLocked() {
		return this.#lockOwner !== null;
	}

	async #getFirestore() {
		if (!this.#firestore) {
			const firebaseModule = await import("../../firebase.js");
			this.#firestore = firebaseModule.fstore;
		}
		return this.#firestore;
	}

	#getRef(firestore) {
		return firestore
			.collection("users")
			.doc(this.uid)
			.collection("aacThreads")
			.doc(this.id);
	}

	async get() {
		const firestore = await this.#getFirestore();
		const snap = await this.#getRef(firestore).get();
		if (!snap.exists) {
			this.context = createDefaultContext();
			this.sdkHistory = [];
			this.messages = [];
			this.outputBoard = null;
			this.isRunning = false;
			this.updatedAt = null;
			return this;
		}

		const data = snap.data() ?? {};
		const lock = data.lock;
		const nowTs = this.#now();

		this.context = structuredClone(data.context ?? createDefaultContext());
		this.sdkHistory = parseJsonField(data.historyJson, []);
		this.messages = Array.isArray(data.messages)
			? structuredClone(data.messages)
			: [];
		this.outputBoard = parseJsonField(data.outputBoardJson, null);
		this.isRunning = Boolean(
			lock && typeof lock.expiresAt === "number" && lock.expiresAt > nowTs,
		);
		this.updatedAt = typeof data.updatedAt === "number" ? data.updatedAt : null;
		return this;
	}

	async lock() {
		const firestore = await this.#getFirestore();
		const ref = this.#getRef(firestore);
		const owner = randomUUID();
		const acquiredAt = this.#now();

		await firestore.runTransaction(async (tx) => {
			const snap = await tx.get(ref);
			const lock = snap.data()?.lock;
			if (
				lock &&
				typeof lock.expiresAt === "number" &&
				lock.expiresAt > acquiredAt
			) {
				throw new ThreadLockError(
					"Another request is already running for this thread.",
				);
			}
			tx.set(
				ref,
				{
					lock: {
						owner,
						acquiredAt,
						expiresAt: acquiredAt + this.#leaseMs,
					},
				},
				{ merge: true },
			);
		});

		this.#lockOwner = owner;
		this.isRunning = true;
		return owner;
	}

	async update() {
		if (this.#lockOwner === null) {
			throw new ThreadLockError("Cannot update thread without holding lock.");
		}

		const owner = this.#lockOwner;
		const firestore = await this.#getFirestore();
		const ref = this.#getRef(firestore);
		const trimmedHistory = trimSdkHistory(this.sdkHistory);
		const updatedAt = this.#now();

		// shortcut: UI messages live on the thread doc (1 MiB Firestore limit); move to a messages subcollection if threads grow beyond a few hundred turns.
		await firestore.runTransaction(async (tx) => {
			const snap = await tx.get(ref);
			if (snap.data()?.lock?.owner !== owner) {
				this.#lockOwner = null;
				throw new ThreadLockError("Thread lock expired before completion.");
			}
			tx.set(
				ref,
				{
					context: this.context,
					historyJson: JSON.stringify(trimmedHistory),
					messages: this.messages,
					outputBoardJson:
						this.outputBoard === null ? null : JSON.stringify(this.outputBoard),
					updatedAt,
				},
				{ merge: true },
			);
		});

		this.sdkHistory = trimmedHistory;
		this.updatedAt = updatedAt;
	}

	async unlock() {
		if (this.#lockOwner === null) {
			return;
		}

		const owner = this.#lockOwner;
		const firestore = await this.#getFirestore();
		const ref = this.#getRef(firestore);

		await firestore.runTransaction(async (tx) => {
			const snap = await tx.get(ref);
			if (snap.data()?.lock?.owner === owner) {
				tx.set(ref, { lock: null }, { merge: true });
			}
		});

		this.#lockOwner = null;
		this.isRunning = false;
	}
}
