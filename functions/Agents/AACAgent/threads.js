import { randomUUID } from "node:crypto";
import { fstore } from "../../firebase.js";

export const DEFAULT_THREAD_ID = "default";
export const DEFAULT_LEASE_MS = 190_000;
export const THREAD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const MAX_RETAINED_USER_TURNS = 5;
const THREADS_COLLECTION = "aac-threads";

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

export class ThreadOwnershipError extends Error {
	constructor() {
		super("Thread does not belong to this user.");
		this.name = "ThreadOwnershipError";
	}
}

export class Thread {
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

	constructor(uid, id = DEFAULT_THREAD_ID) {
		if (typeof uid !== "string" || uid.length === 0 || uid.includes("/")) {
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
	}

	get isLocked() {
		return this.#lockOwner !== null;
	}

	#getRef() {
		return fstore.collection(THREADS_COLLECTION).doc(`${this.uid}-${this.id}`);
	}

	// The doc id `${uid}-${id}` is not injective when uid contains '-' (custom
	// uids), so the stored uid is the source of truth for ownership.
	#assertOwner(snap) {
		if (snap.exists && snap.data()?.uid !== this.uid) {
			throw new ThreadOwnershipError();
		}
	}

	async get() {
		const snap = await this.#getRef().get();
		this.#assertOwner(snap);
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
		const sdkHistory = parseJsonField(data.historyJson, []);
		const outputBoard = parseJsonField(data.outputBoardJson, null);

		this.context = structuredClone(data.context ?? createDefaultContext());
		this.sdkHistory = sdkHistory;
		this.messages = Array.isArray(data.messages)
			? structuredClone(data.messages)
			: [];
		this.outputBoard = outputBoard;
		this.isRunning = Boolean(
			lock && typeof lock.expiresAt === "number" && lock.expiresAt > Date.now(),
		);
		this.updatedAt = typeof data.updatedAt === "number" ? data.updatedAt : null;
		return this;
	}

	async lock() {
		const ref = this.#getRef();
		const owner = randomUUID();
		const acquiredAt = Date.now();

		await fstore.runTransaction(async (tx) => {
			const snap = await tx.get(ref);
			this.#assertOwner(snap);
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
					uid: this.uid,
					lock: {
						owner,
						acquiredAt,
						expiresAt: acquiredAt + DEFAULT_LEASE_MS,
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
		const ref = this.#getRef();
		const trimmedHistory = trimSdkHistory(this.sdkHistory);
		const updatedAt = Date.now();

		// shortcut: UI messages live on the thread doc (1 MiB Firestore limit); move to a messages subcollection if threads grow beyond a few hundred turns.
		await fstore.runTransaction(async (tx) => {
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
						this.outputBoard == null ? null : JSON.stringify(this.outputBoard),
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
		const ref = this.#getRef();

		await fstore.runTransaction(async (tx) => {
			const snap = await tx.get(ref);
			if (snap.data()?.lock?.owner === owner) {
				tx.set(ref, { lock: null }, { merge: true });
			}
		});

		this.#lockOwner = null;
		this.isRunning = false;
	}
}
