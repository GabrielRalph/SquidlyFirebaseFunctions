const { OBBoard, DataClass } = require("./openboard");
const { BoardSetError } = require("./board-set");
const fflate = require("fflate");
const MAX_ENTRY_SIZE = 20 * 1024 * 1024;
const MAX_TOTAL_SIZE = 200 * 1024 * 1024;
const MAX_GRID_DIMENSION = 20;
const MAX_BOARDS = 1000;

/**
 * The only error parseOBZ throws. Its message is safe to show to the user;
 * the underlying error, if any, is kept on `cause` for logging.
 */
class OBZError extends BoardSetError {
    constructor(message, options) {
        super(message, options);
        this.name = "OBZError";
    }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isValidGridDim = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= MAX_GRID_DIMENSION;
};

class OBManifestPaths extends DataClass {
    /** 
     * A mapping of board IDs to their corresponding file paths in the manifest.
     * @type {Object.<string, string>} */
    boards;

    /**
     * A mapping of image IDs to their corresponding file paths in the manifest.
     * @type {Object.<string, string>}
     */
    images = null;

    /**
     * A mapping of sound IDs to their corresponding file paths in the manifest.
     * @type {Object.<string, string>}
     */
    sounds = null;
}

class OBManifest extends DataClass {
    /** 
     * The ID or path of the root board to load when the manifest is loaded,
     * which should correspond to a board ID 
     * or board path in the manifest paths.
     * @type {string} */
    root;

    /** 
     * The paths to the boards, images, and sounds used in the board set,
     * where each path is a string that can be relative to the manifest URL.
     * @type {OBManifestPaths} */
    paths;
    static paths_parser(value) { return OBManifestPaths.make(value); }

    // /** @type {OBImage[]} */
    // images = [];
    // static images_parser(value) { return value ? value.map(i => OBImage.make(i)) : []; }

    /** 
     * The open-board-set format version, which should be 
     * "open-board-set-0.1" for this version of the manifest.
     * @type {string} */
    format = "open-board-set-0.1";


    get rootID() {
        if (Object.hasOwn(this.paths.boards, this.root)) return this.root;
        return Object.hasOwn(this.path2boardID, this.root) ? this.path2boardID[this.root] : undefined;
    }


    validate() {
        if (!isPlainObject(this.paths.boards)) {
            throw new OBZError("Manifest paths.boards must be an object.");
        }
        const path2boardID = {};
        for (const id of Object.keys(this.paths.boards)) {
            const path = this.paths.boards[id];
            if (Object.hasOwn(path2boardID, path)) {
                console.warn("Duplicate path", path);
            } else {
                path2boardID[path] = id;
            }
        }
        this.path2boardID = path2boardID;
    }

    normaliseLoadBoardID(boards) {
        const path2boardID = this.path2boardID || {};
        // Make sure all load_board objects have corresponding board IDs
        for (let boardID in boards) {
            const board = boards[boardID];
            for (let button of board.buttons) {
                if (button.load_board) {
                    const loadBoardID = button.load_board.id;
                    if (!Object.hasOwn(boards, loadBoardID)) {
                        const loadBoardPath = button.load_board.path;
                        if (Object.hasOwn(path2boardID, loadBoardPath)) {
                            const correspondingBoardID = path2boardID[loadBoardPath];
                            // You can now use correspondingBoardID as needed
                            button.load_board.id = correspondingBoardID;
                        } else {
                            console.warn(`Board ${boardID} Button ${button.id} does not have a corresponding board ID or path.`);
                        }
                    } 
                }
            }
        }
    }

}   

/**
 * @param {Buffer} dataBuffer - The OBZ data buffer to load.
 * @property {OBManifest} manifest - The manifest loaded from the OBZ.
 * @property {Object.<string, OBBoard>} boards - A mapping of board IDs to their corresponding OBBoard objects loaded from the OBZ.
 * @returns {{manifest: OBManifest, boards: Object.<string, OBBoard>}} An object containing the manifest and boards loaded from the OBZ.
 */
function parseOBZ(dataBuffer) {
    if (!(dataBuffer instanceof Uint8Array) || dataBuffer.length === 0) {
        throw new OBZError("No OBZ file provided.");
    }

    // Unzip only the manifest and board files, with size limits to stop zip bombs.
    let unzipped;
    let total = 0;
    try {
        unzipped = fflate.unzipSync(dataBuffer, {
            filter: (f) => {
                if (!f.name.endsWith(".json") && !f.name.endsWith(".obf")) return false;
                if (f.originalSize > MAX_ENTRY_SIZE) throw new OBZError(`OBZ entry too large: ${f.name}`);
                total += f.originalSize;
                if (total > MAX_TOTAL_SIZE) throw new OBZError("OBZ contents too large.");
                return true;
            },
        });
    } catch (e) {
        if (e instanceof OBZError) throw e;
        throw new OBZError("Invalid OBZ file.", { cause: e });
    }

    // Zip entries may sit under a top-level folder, so match on whole path segments.
    const fileKeys = Object.keys(unzipped);
    const findFile = (p) => fileKeys.find(key => key === p || key.endsWith("/" + p));

    const manifestFile = findFile("manifest.json");
    if (!manifestFile) {
        throw new OBZError("Manifest file not found in OBZ.");
    }

    let manifest;
    try {
        const manifestJSON = JSON.parse(fflate.strFromU8(unzipped[manifestFile]));
        manifest = OBManifest.make(manifestJSON);
    } catch (e) {
        if (e instanceof OBZError) throw e;
        throw new OBZError("Failed to parse manifest.", { cause: e });
    }

    const boardEntries = Object.entries(manifest.paths.boards);
    if (boardEntries.length === 0) {
        throw new OBZError("OBZ contains no boards.");
    }
    if (boardEntries.length > MAX_BOARDS) {
        throw new OBZError(`OBZ contains more than ${MAX_BOARDS} boards.`);
    }
    if (manifest.rootID === undefined) {
        throw new OBZError("Root board not found in manifest.");
    }

    const boards = {};
    for (const [boardID, boardPath] of boardEntries) {
        if (boardID === "__proto__") {
            throw new OBZError("Invalid board ID in manifest.");
        }
        const boardFile = typeof boardPath === "string" && boardPath.length > 0 ? findFile(boardPath) : undefined;
        if (!boardFile) {
            throw new OBZError(`Board file not found for board ID ${boardID}.`);
        }

        let boardJSON;
        try {
            boardJSON = JSON.parse(fflate.strFromU8(unzipped[boardFile]));
        } catch (e) {
            throw new OBZError(`Failed to parse board ${boardID}.`, { cause: e });
        }

        // Check the grid before OBBoard.make, which allocates rows x columns.
        const grid = isPlainObject(boardJSON) ? boardJSON.grid : null;
        if (!isPlainObject(grid) || !isValidGridDim(grid.rows) || !isValidGridDim(grid.columns)) {
            throw new OBZError(`Board ${boardID} must have between 1 and ${MAX_GRID_DIMENSION} rows and columns.`);
        }

        try {
            boards[boardID] = OBBoard.make(boardJSON);
        } catch (e) {
            throw new OBZError(`Failed to parse board ${boardID}.`, { cause: e });
        }
    }

    return {
        manifest,
        boards,
    }
}


/**
 * Parses an OBZ file into a board set for uploadBoardSet.
 * @param {Uint8Array} dataBuffer
 * @returns {import("./board-set").BoardSet}
 * @throws {OBZError}
 */
function obzToBoardSet(dataBuffer) {
    const { manifest, boards } = parseOBZ(dataBuffer);
    manifest.normaliseLoadBoardID(boards);
    return { boards, rootID: manifest.rootID };
}


module.exports = {
    parseOBZ,
    obzToBoardSet,
    OBZError,
}
