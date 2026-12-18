import { onCall } from "firebase-functions/https";
import { error as logError } from "firebase-functions/logger";
import { isNonNullObject, validateData } from "../../Shared/shared.js";
import { runAgent } from "./main-agent.js";
import { Thread, ThreadLockError } from "./threads.js";

const isPlainObject = (v) => isNonNullObject(v) && !Array.isArray(v);

export const VALIDATORS = [
	(req) => {
		if (
			!isPlainObject(req) ||
			!isPlainObject(req.auth) ||
			typeof req.auth.uid !== "string" ||
			req.auth.uid.length === 0
		) {
			return "User not authenticated.";
		}
	},
	({ data }) => {
		if (!isPlainObject(data)) {
			return "No request data provided.";
		}
	},
	({ data: { threadId } }) => {
		if (
			threadId !== undefined &&
			threadId !== null &&
			!Thread.isValidId(threadId)
		) {
			return "threadId must be 1-64 characters using only letters, numbers, '-' or '_'.";
		}
	},
	({ data: { message } }) => {
		if (typeof message !== "string" || message.trim().length === 0) {
			return "message must be a non-empty string.";
		}
	},
];

export const onInvokeAgent = onCall(
	{ region: "australia-southeast1", timeoutSeconds: 180 },
	async (req) => {
		const errors = [];
		let threadId = null;
		let reply = null;	
		let outputBoard = null;

		if ((await validateData(req, VALIDATORS, errors))) {
			const thread = new Thread(req.auth.uid, req.data.threadId);
			try {
				await thread.lock();
				await thread.get();
	
				({ reply, outputBoard } = await runAgent(
					req.data.message,
					thread,
				));

				await thread.update();
				threadId = thread.id;
			} catch (err) {
				if (err instanceof ThreadLockError) {
					errors.push(err.message);
				} else {
					logError("AACAgent invokeAgent failed", err);
					errors.push("Failed to process agent request.");
				}
				threadId = thread.id;
			} finally {
				try {
					await thread.unlock();
				} catch (unlockErr) {
					logError("AACAgent failed to release thread lock", unlockErr);
				}
			}
		}

		return { errors, threadId, reply, outputBoard};
	},
);
