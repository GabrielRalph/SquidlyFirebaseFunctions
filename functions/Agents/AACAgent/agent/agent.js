import { Agent } from "@openai/agents";
import { AAC_AGENT_INSTRUCTIONS } from "./instructions.js";
import { updateBoardContext } from "./tools.js";

const agent = new Agent({
	name: "AAC Board Generator Agent",
	instructions: ({ context }) =>
		`${AAC_AGENT_INSTRUCTIONS}\n<saved_requirements>\n${JSON.stringify(context.requirements)}\n</saved_requirements>`,
	model: "gpt-6-luna",
	tools: [updateBoardContext],
	modelSettings: {
		toolChoice: "required",
		parallelToolCalls: false,
		maxTokens: 20000,
	},
	resetToolChoice: true,
});

export { agent };
