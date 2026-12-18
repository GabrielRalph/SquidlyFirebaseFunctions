import { run } from "@openai/agents";
import { onCall } from "firebase-functions/https";
import { fstore } from "../../firebase.js";
import { textVectorSearch } from "../../Symbols/search.js";
import { agent } from "./agent/agent.js";
import { createGetThread, createInvokeAgent } from "./main.js";
import { DEFAULT_SYMBOL_SETS } from "./utils/openboard-converter.js";

const invokeAgent = createInvokeAgent({
	firestore: fstore,
	runAgent: run,
	agent,
	searchSymbols: (keyword, uid) =>
		textVectorSearch(keyword, DEFAULT_SYMBOL_SETS, uid),
});

const getThread = createGetThread({
	firestore: fstore,
});

export const onInvokeAgent = onCall(
	{ region: "australia-southeast1", timeoutSeconds: 180 },
	invokeAgent,
);

export const onGetThread = onCall(
	{ region: "australia-southeast1" },
	getThread,
);
