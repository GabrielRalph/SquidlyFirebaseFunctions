import { randomUUID } from "node:crypto";
import { HttpsError } from "firebase-functions/https";
import { error as logErrorDefault } from "firebase-functions/logger";
import { updateBoardContext } from "./agent/tools.js";
import { BoardContextSchema } from "./schema/context.js";
import { convertOpenBoard } from "./utils/openboard-converter.js";

export const DEFAULT_THREAD_ID = "default";
export const DEFAULT_LEASE_MS = 190_000;

const THREAD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const createDefaultContext = () => ({
	requirements: { topic: null, rows: null, columns: null },
	board: null,
});

export function requireAuthUid(auth) {
	if (
		typeof auth !== "object" ||
		auth === null ||
		typeof auth.uid !== "string" ||
		auth.uid.length === 0
	) {
		throw new HttpsError("unauthenticated", "User not authenticated");
	}
	return auth.uid;
}

export function resolveThreadId(rawThreadId) {
	if (rawThreadId === undefined || rawThreadId === null) {
		return DEFAULT_THREAD_ID;
	}
	if (typeof rawThreadId !== "string" || !THREAD_ID_PATTERN.test(rawThreadId)) {
		throw new HttpsError(
			"invalid-argument",
			"threadId must be 1-64 characters using only letters, numbers, '-' or '_'",
		);
	}
	return rawThreadId;
}

export function parseUserMessage(rawMessage) {
	if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
		throw new HttpsError(
			"invalid-argument",
			"message must be a non-empty string",
		);
	}
	return { role: "user", content: rawMessage.trim() };
}

export function getThreadRef(firestore, uid, threadId) {
	return firestore
		.collection("users")
		.doc(uid)
		.collection("aacThreads")
		.doc(threadId);
}

export async function acquireThreadLock(
	firestore,
	threadRef,
	{ leaseMs = DEFAULT_LEASE_MS, now = Date.now() } = {},
) {
	const owner = randomUUID();
	await firestore.runTransaction(async (tx) => {
		const snap = await tx.get(threadRef);
		const lock = snap.data()?.lock;
		if (lock && typeof lock.expiresAt === "number" && lock.expiresAt > now) {
			throw new HttpsError(
				"aborted",
				"Another request is already running for this thread.",
			);
		}
		tx.set(
			threadRef,
			{ lock: { owner, acquiredAt: now, expiresAt: now + leaseMs } },
			{ merge: true },
		);
	});
	return owner;
}

export async function releaseThreadLock(firestore, threadRef, owner) {
	await firestore.runTransaction(async (tx) => {
		const snap = await tx.get(threadRef);
		if (snap.data()?.lock?.owner === owner) {
			tx.set(threadRef, { lock: null }, { merge: true });
		}
	});
}

function parseJsonField(raw, fallback) {
	if (typeof raw !== "string" || raw.length === 0) {
		return fallback;
	}
	return JSON.parse(raw);
}

export async function readThreadDoc(threadRef, { now = Date.now() } = {}) {
	const snap = await threadRef.get();
	if (!snap.exists) {
		return {
			context: createDefaultContext(),
			sdkHistory: [],
			messages: [],
			outputBoard: null,
			isRunning: false,
			updatedAt: null,
		};
	}

	const data = snap.data() ?? {};
	const lock = data.lock;
	return {
		context: structuredClone(data.context ?? createDefaultContext()),
		sdkHistory: parseJsonField(data.historyJson, []),
		messages: Array.isArray(data.messages)
			? structuredClone(data.messages)
			: [],
		outputBoard: parseJsonField(data.outputBoardJson, null),
		isRunning: Boolean(
			lock && typeof lock.expiresAt === "number" && lock.expiresAt > now,
		),
		updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : null,
	};
}

export function createInvokeAgent({
	firestore,
	runAgent,
	agent,
	convertBoard = convertOpenBoard,
	searchSymbols,
	leaseMs = DEFAULT_LEASE_MS,
	now = Date.now,
	logError = logErrorDefault,
}) {
	return async (req) => {
		const uid = requireAuthUid(req.auth);
		const { message, threadId: rawThreadId } = req.data ?? {};
		const threadId = resolveThreadId(rawThreadId);
		
		const userMessage = parseUserMessage(message);
		const threadRef = getThreadRef(firestore, uid, threadId);

		const startedAt = now();
		let owner = null;
		let lockReleased = false;

		try {
			owner = await acquireThreadLock(firestore, threadRef, {
				leaseMs,
				now: startedAt,
			});

			const state = await readThreadDoc(threadRef, { now: now() });
			const context = structuredClone(state.context);
			const updatedMessages = [...state.sdkHistory, userMessage];

			const result = await runAgent(agent, updatedMessages, { context });
			const reply = result.finalOutput?.trim();
			if (!reply) {
				throw new Error("No final output");
			}

			const updated = result.newItems.some(
				(item) =>
					item.type === "tool_call_output_item" &&
					item.executionStatus === "executed" &&
					item.rawItem.type === "function_call_result" &&
					item.rawItem.name === updateBoardContext.name,
			);
			if (!updated) {
				throw new Error("Context was not updated in this run");
			}

			const updatedContext = BoardContextSchema.parse(
				result.runContext.context,
			);
			const { topic, rows, columns } = updatedContext.requirements;
			const { board } = updatedContext;
			const complete = topic !== null && rows !== null && columns !== null;
			if (complete && board === null) {
				throw new Error("No board submitted for complete requirements");
			}

			const outputBoard =
				board === null ? null : await convertBoard(board, { searchSymbols, uid });
			const history = result.history;
			const turnStarts = history.flatMap((item, index) =>
				item.role === "user" ? [index] : [],
			);
			const start = turnStarts.at(-5) ?? turnStarts[0] ?? history.length;
			const finishedAt = now();

			// shortcut: UI messages live on the thread doc (1 MiB Firestore limit); move to a messages subcollection if threads grow beyond a few hundred turns.
			const nextMessages = [
				...state.messages,
				{ role: "user", content: userMessage.content, createdAt: startedAt },
				{ role: "assistant", content: reply, createdAt: finishedAt },
			];

			await firestore.runTransaction(async (tx) => {
				const snap = await tx.get(threadRef);
				if (snap.data()?.lock?.owner !== owner) {
					throw new HttpsError(
						"aborted",
						"Thread lock expired before completion.",
					);
				}
				tx.set(
					threadRef,
					{
						context: updatedContext,
						historyJson: JSON.stringify(history.slice(start)),
						messages: nextMessages,
						outputBoardJson:
							outputBoard === null ? null : JSON.stringify(outputBoard),
						updatedAt: finishedAt,
						lock: null,
					},
					{ merge: true },
				);
			});
			lockReleased = true;

			return { threadId, reply, outputBoard };
		} catch (err) {
			if (err instanceof HttpsError) {
				throw err;
			}
			logError("AACAgent invokeAgent failed", err);
			throw new HttpsError("internal", "Failed to process agent request");
		} finally {
			if (owner !== null && !lockReleased) {
				try {
					await releaseThreadLock(firestore, threadRef, owner);
				} catch (unlockErr) {
					logError("AACAgent failed to release thread lock", unlockErr);
				}
			}
		}
	};
}

export function createGetThread({
	firestore,
	now = Date.now,
	logError = logErrorDefault,
}) {
	return async (req) => {
		const uid = requireAuthUid(req.auth);
		const { threadId: rawThreadId } = req.data ?? {};
		const threadId = resolveThreadId(rawThreadId);
		const threadRef = getThreadRef(firestore, uid, threadId);

		try {
			const state = await readThreadDoc(threadRef, { now: now() });
			return {
				threadId,
				requirements: state.context.requirements,
				outputBoard: state.outputBoard,
				messages: state.messages,
				isRunning: state.isRunning,
				updatedAt: state.updatedAt,
			};
		} catch (err) {
			if (err instanceof HttpsError) {
				throw err;
			}
			logError("AACAgent getThread failed", err);
			throw new HttpsError("internal", "Failed to load thread");
		}
	};
}
