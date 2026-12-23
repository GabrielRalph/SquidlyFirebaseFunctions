/**
 * Format-independent logic for importing a set of boards: assigning new IDs,
 * working out each board's file path from the links between boards, and
 * writing the boards and their folders to Firestore and Storage.
 *
 * File-format parsers (obz.js, gridset.js) turn a file into a BoardSet,
 * which uploadBoardSet then saves.
 */
const { fstore } = require("../firebase");
const { OBBoard, OBButton } = require("./openboard");
const { BOARD_COLLECTION, Path, PATH_SEPERATOR, uploadBoardSetToStorage, OBFileMetadata } = require("./shared");

/**
 * @typedef {Object} BoardSet
 * @property {Object<string, OBBoard>} boards - Boards keyed by ID; load_board links refer to these IDs.
 * @property {string} rootID - The ID of the root (home) board.
 */

/**
 * Base class for every error thrown while importing a board file. Its message
 * is safe to show to the user; the underlying error, if any, is kept on `cause`.
 */
class BoardSetError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = "BoardSetError";
    }
}

// Board names and button labels become path parts, so they must not contain the separator.
const toPathPart = (s) => String(s).replaceAll(PATH_SEPERATOR, "/").trim();

class GraphGeneric {
    constructor(getChildren, getParents) {
        this.getChildren = getChildren;
    }

    *breadthFirstSearch(rootID, includeRoot = true) {
        let queue = [rootID];
        let visited = new Set();

        while (queue.length > 0) {
            const current = queue.shift();
            if (!visited.has(current)) {
                visited.add(current);

                if (includeRoot || current !== rootID) {
                    yield current;
                }

                const children = this.getChildren(current);
                for (const child of children) {
                    if (!visited.has(child)) {
                        queue.push(child);
                    }
                }
            }
        }
    }
}


function getNewBoardID() {
    const boardsRef = fstore.collection(BOARD_COLLECTION);
    return boardsRef.doc().id;
}


/**
 * @param {Object<string, OBBoard>} oldBoards - The mapping of old board IDs to their corresponding OBBoard objects.
 * @returns {[Object<string, OBBoard>, Object<string, string>]} The boards keyed by their new IDs, and a mapping of old IDs to new IDs.
 */
function assignNewIDs(oldBoards) {
     const boardsRef = fstore.collection(BOARD_COLLECTION);

    let oldID2NewID = {};
    for (const oldID in oldBoards) {
        const newID = boardsRef.doc().id;
        oldID2NewID[oldID] = newID;
    }

    const newBoards = {};
    for (const oldID in oldBoards) {
        const oldBoard = oldBoards[oldID];
        const newID = oldID2NewID[oldID];

        const newBoard = OBBoard.make({
            ...oldBoard.toJSON(),
            id: newID,
        })

        newBoard.buttons = newBoard.buttons.map(button => {
            const buttonJSON = button.toJSON();
            if (button.load_board) {
                const oldLinkedID = button.load_board.id;
                if (Object.hasOwn(oldID2NewID, oldLinkedID)) {
                    buttonJSON.load_board = {id: oldID2NewID[oldLinkedID]};
                } else {
                    console.warn(`Warning: Board ${newID} has a button that references a non-existent board ID ${oldLinkedID}.`);
                    buttonJSON.load_board = null;
                }
            }
            return OBButton.make(buttonJSON);
        });

        newBoards[newID] = newBoard;
    }

    return [newBoards, oldID2NewID];
}


/**
 * @param {Object<string, OBBoard>} boards
 * @returns {[Object<string, string[]>, Set<string>]}
 */
function getPaths(boards, specifiedRootBoards = []) {
    specifiedRootBoards = Array.isArray(specifiedRootBoards) ? specifiedRootBoards : [];

    let getLinkedBoards = id => (boards[id]?.linkedBoards ?? []).map(b => b.id)


    let allBoardIDs = Object.keys(boards);

    // Create a mapping of topics that lead to each topic (i.e., parent connections)
    let boardsThatLeadTo = Object.create(null);
    for (const boardID in boards) {
        const linkedBoards = getLinkedBoards(boardID);

        for (const linkedBoardID of linkedBoards) {
            if (!Object.hasOwn(boards, linkedBoardID)) {
                console.warn(`Warning: Board ${boardID} links to a non-existent board ID ${linkedBoardID}.`);
            } else {
                if (!boardsThatLeadTo[linkedBoardID]) {
                    boardsThatLeadTo[linkedBoardID] = new Set();
                }
                boardsThatLeadTo[linkedBoardID].add(boardID);
            }
        }
    }

    let getBoardsThatLeadTo = boardID => boardsThatLeadTo[boardID] ? Array.from(boardsThatLeadTo[boardID]) : [];

    // Identify root topics (topics that are not led to by any other topic)
    let rootBoards = [...new Set([
        ...specifiedRootBoards, // Root by explicit specification
        ...allBoardIDs.filter(id => !boardsThatLeadTo[id])  // Root by lack of incoming links
    ])];

    // Build a graph representation of the topics for easier traversal
    const G = new GraphGeneric(
        getLinkedBoards,
        getBoardsThatLeadTo
    );

    // For every root topic, compute the paths from the root to all reachable topics
    const getPathGroup = id => {
        const pathGroup = {[id]: [id]};

        let getPath = (boardID) => {
            let p = getBoardsThatLeadTo(boardID)
                .filter(id => Object.hasOwn(pathGroup, id))
                .map(id => pathGroup[id]);

            if (p.length === 0) {
                throw new Error("No path found for " + boardID);
            }

            let bestPath = p.reduce((a, b) => a.length <= b.length ? a : b, p[0]);

            return [...bestPath, boardID];
        }

        for (const id2 of G.breadthFirstSearch(id, false)) {
            if (Object.hasOwn(boards, id2)) {
                pathGroup[id2] = getPath(id2);
            }
        }

        return pathGroup
    };
    let pathesPerRoot = rootBoards.map(getPathGroup);

    // Boards in a loop that no root reaches (e.g. A <-> B, nothing else linking in)
    // have incoming links but no path: make one board of each such loop a root too.
    const reached = new Set(pathesPerRoot.flatMap(g => Object.keys(g)));
    for (const boardID of allBoardIDs) {
        if (!reached.has(boardID)) {
            const group = getPathGroup(boardID);
            Object.keys(group).forEach(id => reached.add(id));
            rootBoards.push(boardID);
            pathesPerRoot.push(group);
        }
    }

    const specifiedGroups = pathesPerRoot.filter((_, i) => specifiedRootBoards.includes(rootBoards[i]));

    const finalTopicPaths = {}
    for (const boardID in boards) {
        // A board reachable from a specified root keeps that root's path, even if an
        // unlinked board that also leads to it (or to the root itself) has a bigger group.
        const preferred = specifiedGroups.find(paths => Object.hasOwn(paths, boardID));
        const pGroups = pathesPerRoot.filter(paths => Object.hasOwn(paths, boardID));
        if (preferred) {
            finalTopicPaths[boardID] = preferred[boardID];
        } else if (pGroups.length > 1) {
            // If there are multiple paths to the same topic,
            // we need to decide which one to keep as the final path.
            let sizes = pGroups.map(pGroup => Object.keys(pGroup).length);
            let biggestGroup = pGroups[sizes.indexOf(Math.max(...sizes))];

            finalTopicPaths[boardID] = biggestGroup[boardID];
        } else if (pGroups.length === 1) {
            finalTopicPaths[boardID] = pGroups[0][boardID];
        } else {
            console.warn("No path found for boardID:", boardID);
        }
    }

    return [finalTopicPaths, new Set(rootBoards)];
}


function boardPathToButtonPath(path, boards) {
    let getButtonLabelThatLinks = (id1, id2) => {
        const board = boards[id1];
        const button = board.buttons.find(button => button.load_board?.id === id2);
        if (button) {
            return button.label || button.id;
        }
        return "NULL";
    }
    let newPath = []
    for (let i = 1; i < path.length; i++) {
        const label = getButtonLabelThatLinks(path[i - 1], path[i]);
        newPath.push(label);
    }
    return new Path(newPath);
}


async function getDocByPath(path, owner) {
    const boardCol = fstore.collection(BOARD_COLLECTION)
    const results = await boardCol.where("path", "==", path).where("owner", "==", owner).get();
    return results;
}


/**
 * Checks the owner and destination of an upload.
 * @returns {Path} The parsed destination path.
 * @throws {BoardSetError}
 */
function parseDestination(pathRoot, owner) {
    if (typeof owner !== "string" || owner.length === 0) {
        throw new BoardSetError("Upload failed: no owner provided.");
    }
    if (!(pathRoot instanceof Path) && typeof pathRoot !== "string") {
        throw new BoardSetError("Upload failed: invalid destination path.");
    }
    pathRoot = Path.parse(pathRoot);
    // An empty root (e.g. "/") would leave a single root board at path "" and
    // multiple roots with no containing folder to return.
    if (!(pathRoot instanceof Path) || pathRoot.length === 0) {
        throw new BoardSetError("Upload failed: invalid destination path.");
    }
    return pathRoot;
}


/**
 * Gives the boards new IDs and works out the file path of every board, plus
 * the folders above them.
 * @param {BoardSet} boardSet
 * @param {string|Path} pathRoot
 * @param {string} owner
 */
function generateUploadData({ boards: oldBoards, rootID: oldRoot }, pathRoot, owner) {
    pathRoot = parseDestination(pathRoot, owner);

    const [newBoards, old2new] = assignNewIDs(oldBoards);
    const newRoot = old2new[oldRoot];
    let [paths, roots] = getPaths(newBoards, newRoot ? [newRoot] : []);

    // Keep everything in the root board's set: boards the root can't reach (other
    // unlinked boards and what they lead to) go directly under the root board.
    if (newRoot) {
        for (const boardID in paths) {
            if (paths[boardID][0] !== newRoot) paths[boardID] = [newRoot, ...paths[boardID]];
        }
        roots = new Set([newRoot]);
    }


    // First non-empty candidate as a path part; empty parts would be dropped by Path and collapse a level.
    const pickPathPart = (...candidates) => {
        for (const c of candidates) {
            if (typeof c === "string" || typeof c === "number") {
                const part = toPathPart(c);
                if (part.length > 0) return part;
            }
        }
        return crypto.randomUUID();
    }

    let getButtonLabelThatLinks = (id1, id2) => {
        const dest = newBoards[id2];
        const button = newBoards[id1].buttons.find(button => button.load_board?.id === id2);
        const destName = dest.name !== "empty board" ? dest.name : null;
        return pickPathPart(destName, button?.label, button?.id);
    }

    const metadata = {}
    const boards = {}
    const oneRoot = roots.size === 1;
    const pagePaths = new Set();
    for (let boardID in paths) {
        const pagePathParts = []
        const path = paths[boardID];

        if (!oneRoot) {
            const root = newBoards[path[0]];
            pagePathParts.push(pickPathPart(root.name, root.id));
        }

        for (let i = 1; i < path.length; i++) {
            const label = getButtonLabelThatLinks(path[i - 1], path[i]);
            pagePathParts.push(label);
        }

        let pagePath = pathRoot.join(new Path(pagePathParts)).toString();
        let prefix = "";
        let count = 1;
        while (pagePaths.has(pagePath + prefix)) prefix = count++;
        pagePath += prefix;
        pagePaths.add(pagePath);

        metadata[boardID] = OBFileMetadata.make({
            path: pagePath,
            owner,
            isDirectory: false,
        });
        boards[boardID] = newBoards[boardID];
    }

    // Create directories for path parts
    let lastID = null;
    for (let i = 1; i <= (pathRoot.length - (oneRoot ? 1 : 0)); i++) {
        let dirPath = pathRoot.slice(0, i);
        const id = getNewBoardID()
        lastID = id;
        metadata[id] = OBFileMetadata.make({
            path: dirPath.toString(),
            owner,
            isDirectory: true,
        });
    }

    const rootID = oneRoot ? [...roots][0] : lastID

    return { metadata, boards, roots, rootID};
}


/**
 * Saves a board set under `pathRoot` for `owner`.
 * @param {BoardSet} boardSet
 * @param {string|Path} pathRoot
 * @param {string} owner
 * @param {boolean} [debug] - Log the paths instead of writing anything.
 * @returns {Promise<string>} The ID of the root board, or of the folder holding the roots.
 * @throws {BoardSetError} for every failure; the message is safe to show the user.
 */
async function uploadBoardSet(boardSet, pathRoot, owner, debug = false) {
    parseDestination(pathRoot, owner);
    if (debug) {
        console.log("Debug mode on");
    }

    let uploadData;
    try {
        uploadData = generateUploadData(boardSet, pathRoot, owner);
    } catch (e) {
        if (e instanceof BoardSetError) throw e;
        throw new BoardSetError("Failed to process the boards.", { cause: e });
    }
    const { metadata, boards, roots } = uploadData;
    let { rootID } = uploadData;

    // Check for duplicate paths
    let existing;
    try {
        existing = await Promise.all(Object.entries(metadata).map(async ([id, { path }]) => {
            const snap = await getDocByPath(path, owner);
            const live = snap.docs.find(doc => !doc.data().deletedAt);
            return [id, live ? live.id : null];
        }));
    } catch (e) {
        throw new BoardSetError("Upload failed. Please try again.", { cause: e });
    }
    for (const [id, existingID] of existing) {
        if (existingID === null) continue;
        if (metadata[id].isDirectory) {
            if (debug) console.log(`DELETED: ${id}: ${metadata[id].path}(dir)`);
            delete metadata[id];
            // The containing folder already exists: return its ID, not the one we didn't write.
            if (id === rootID) rootID = existingID;
        } else {
            throw new BoardSetError(`Duplicate file path: ${metadata[id].path}`);
        }
    }

    if (debug) {
        console.log(Object.entries(metadata).map(([id, m]) => `${m.isDirectory ? "D - " : "B - "}${roots.has(id) ? `[${id}]` : ` ${id} `}: ${m.path}`).join("\n"));
        return;
    }

    try {
        await uploadBoardSetToStorage(metadata, boards);
    } catch (e) {
        throw new BoardSetError("Upload failed. Some boards may not have been saved.", { cause: e });
    }

    return rootID;
}


module.exports = {
    BoardSetError,
    GraphGeneric,
    getNewBoardID,
    assignNewIDs,
    getPaths,
    boardPathToButtonPath,
    getDocByPath,
    parseDestination,
    generateUploadData,
    uploadBoardSet,
}
