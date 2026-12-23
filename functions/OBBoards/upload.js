/**
 * Imports a board file of any supported type: parses it with the parser for
 * its type, then saves the boards with uploadBoardSet.
 *
 * To support a new file type, write a parser that returns a BoardSet and
 * throws a BoardSetError subclass, then add it to UPLOAD_TYPES.
 */
const { BoardSetError, parseDestination, uploadBoardSet } = require("./board-set.js");
const { obzToBoardSet } = require("./obz.js");
const { gridsetToBoardSet } = require("./gridset.js");

/**
 * @type {Object<string, {extension: string, label: string, toBoardSet: (data: Uint8Array) => import("./board-set").BoardSet}>}
 */
const UPLOAD_TYPES = Object.freeze({
    OBZ: { extension: "obz", label: "OBZ", toBoardSet: obzToBoardSet },
    GRIDSET: { extension: "gridset", label: "gridset", toBoardSet: gridsetToBoardSet },
});

function isUploadType(type) {
    return typeof type === "string" && Object.hasOwn(UPLOAD_TYPES, type);
}

/**
 * @param {string} type - A key of UPLOAD_TYPES, e.g. "OBZ" or "GRIDSET".
 * @param {Uint8Array} dataBuffer - The file contents.
 * @param {string|import("./shared").Path} pathRoot - Where to put the boards.
 * @param {string} owner - The user ID that will own the boards.
 * @param {boolean} [debug] - Log the paths instead of writing anything.
 * @returns {Promise<string>} The ID of the root board, or of the folder holding the roots.
 * @throws {BoardSetError} for every failure; the message is safe to show the user.
 */
async function uploadBoardFile(type, dataBuffer, pathRoot, owner, debug = false) {
    if (!isUploadType(type)) {
        throw new BoardSetError("Unsupported file type.");
    }
    // Check the destination before the (possibly slow) parse.
    parseDestination(pathRoot, owner);

    const { label, toBoardSet } = UPLOAD_TYPES[type];
    let boardSet;
    try {
        boardSet = toBoardSet(dataBuffer);
    } catch (e) {
        if (e instanceof BoardSetError) throw e;
        throw new BoardSetError(`Failed to process ${label} file.`, { cause: e });
    }

    return await uploadBoardSet(boardSet, pathRoot, owner, debug);
}

module.exports = {
    UPLOAD_TYPES,
    isUploadType,
    uploadBoardFile,
};
