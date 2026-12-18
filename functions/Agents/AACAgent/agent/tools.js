import { tool } from "@openai/agents";
import { BoardContextSchema } from "../schema/context.js";
export const updateBoardContext = tool({
    name: "update_board_context",
    description: "Save the full board requirements and draft. Preserve known requirements unless changed or cleared. Use board: null until a matching draft is ready.",
    parameters: BoardContextSchema,
    errorFunction: null,
    execute: (input, runContext) => {
        if (!runContext)
            throw new Error("Run context is required");
        const next = BoardContextSchema.parse(input);
        if (next.board !== null) {
            const maxButtons = next.board.grid.rows * next.board.grid.columns;
            if (next.board.buttons.length > maxButtons) {
                return `Board contains ${next.board.buttons.length} buttons, exceeding the ${next.board.grid.rows}x${next.board.grid.columns} grid capacity of ${maxButtons} cells. Remove ${next.board.buttons.length - maxButtons} button(s) and call update_board_context again.`;
            }
        }
        Object.assign(runContext.context, next);
        return next.requirements;
    },
});
