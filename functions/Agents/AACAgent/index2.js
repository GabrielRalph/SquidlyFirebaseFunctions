import { onCall } from "firebase-functions/https";
import { error as logErrorDefault } from "firebase-functions/logger";
import { fstore } from "../../firebase.js";
import { isNonNullObject, validateData } from "../../Shared/shared.js";
import { textVectorSearch } from "../../Symbols/search.js";
import { agent as defaultAgent } from "./agent/agent.js";
import { runAgent as runAgentDefault } from "./main-agent.js";
import { DEFAULT_LEASE_MS, Thread, ThreadLockError } from "./threads.js";
import { DEFAULT_SYMBOL_SETS } from "./utils/openboard-converter.js";

function isPlainObject(value) {
	return isNonNullObject(value) && !Array.isArray(value);
}

function validateAuthenticated(req) {
	if (
		!isPlainObject(req) ||
		!isPlainObject(req.auth) ||
		typeof req.auth.uid !== "string" ||
		req.auth.uid.length === 0
	) {
		return "User not authenticated.";
	}
}

function validateOptionalThreadId({ data }) {
	const rawThreadId = data?.threadId;
	if (
		rawThreadId !== undefined &&
		rawThreadId !== null &&
		!Thread.isValidId(rawThreadId)
	) {
		return "threadId must be 1-64 characters using only letters, numbers, '-' or '_'.";
	}
}

export const GET_THREAD_VALIDATORS = [
	validateAuthenticated,
	({ data }) => {
		if (data !== undefined && data !== null && !isPlainObject(data)) {
			return "Invalid request data.";
		}
	},
	validateOptionalThreadId,
];

export const INVOKE_AGENT_VALIDATORS = [
	validateAuthenticated,
	({ data }) => {
		if (!isPlainObject(data)) {
			return "No request data provided.";
		}
	},
	validateOptionalThreadId,
	({ data }) => {
		if (
			typeof data.message !== "string" ||
			data.message.trim().length === 0
		) {
			return "message must be a non-empty string.";
		}
	},
];

export function createInvokeAgentHandler({
	firestore = fstore,
	agent = defaultAgent,
	runAgent = runAgentDefault,
	run,
	searchSymbols,
	leaseMs = DEFAULT_LEASE_MS,
	now = Date.now,
	logError = logErrorDefault,
	createThread,
} = {}) {
	const resolvedSearchSymbols =
		searchSymbols ??
		((keyword, uid) => textVectorSearch(keyword, DEFAULT_SYMBOL_SETS, uid));

	return async (req) => {
		const errors = [];
		if (!(await validateData(req, INVOKE_AGENT_VALIDATORS, errors))) {
			return { errors, threadId: null, reply: null, outputBoard: null };
		}

		const uid = req.auth.uid;
		const threadId = Thread.resolveId(req.data.threadId);
		const thread = createThread
			? createThread(uid, threadId)
			: new Thread(uid, threadId, { firestore, leaseMs, now });

		try {
			await thread.lock();
			await thread.get();
			const { reply, outputBoard } = await runAgent(
				agent,
				req.data.message,
				thread,
				{
					run,
					searchSymbols: resolvedSearchSymbols,
					now,
				},
			);
			await thread.update();
			return { errors, threadId: thread.id, reply, outputBoard };
		} catch (err) {
			if (err instanceof ThreadLockError) {
				errors.push(err.message);
			} else {
				logError("AACAgent invokeAgent failed", err);
				errors.push("Failed to process agent request.");
			}
			return { errors, threadId: thread.id, reply: null, outputBoard: null };
		} finally {
			try {
				await thread.unlock();
			} catch (unlockErr) {
				logError("AACAgent failed to release thread lock", unlockErr);
			}
		}
	};
}

export function createGetThreadHandler({
	firestore = fstore,
	now = Date.now,
	logError = logErrorDefault,
	createThread,
} = {}) {
	return async (req) => {
		const errors = [];
		if (!(await validateData(req, GET_THREAD_VALIDATORS, errors))) {
			return {
				errors,
				threadId: null,
				requirements: null,
				outputBoard: null,
				messages: [],
				isRunning: false,
				updatedAt: null,
			};
		}

		const uid = req.auth.uid;
		const threadId = Thread.resolveId(req.data?.threadId);
		const thread = createThread
			? createThread(uid, threadId)
			: new Thread(uid, threadId, { firestore, now });

		try {
			await thread.get();
			return {
				errors,
				threadId: thread.id,
				requirements: thread.context.requirements,
				outputBoard: thread.outputBoard,
				messages: thread.messages,
				isRunning: thread.isRunning,
				updatedAt: thread.updatedAt,
			};
		} catch (err) {
			logError("AACAgent getThread failed", err);
			errors.push("Failed to load thread.");
			return {
				errors,
				threadId: thread.id,
				requirements: null,
				outputBoard: null,
				messages: [],
				isRunning: false,
				updatedAt: null,
			};
		}
	};
}

export const onInvokeAgent = onCall(
	{ region: "australia-southeast1", timeoutSeconds: 180 },
	createInvokeAgentHandler(),
);

export const onGetThread = onCall(
	{ region: "australia-southeast1" },
	createGetThreadHandler(),
);
