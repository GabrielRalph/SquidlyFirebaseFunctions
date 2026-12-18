const { fstore, FieldValue } = require("../firebase");
const { OBBoard, DataClass, OBLoadBoard, OBButton } = require("./openboard");
const { BOARD_COLLECTION, Path, encodeBoard, uploadBoardToStorage, uploadBoardSetToStorage, OBFileMetadata } = require("./shared");
const fflate = require("fflate");
const MAX_ENTRY_SIZE = 20 * 1024 * 1024;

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
        return this.root in this.paths.boards ? this.root : this.path2boardID[this.root];
    }


    validate() {
        const path2boardID = {};
        for (const id in this.paths.boards) {
            const path = this.paths.boards[id];
            if (path in path2boardID) {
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
                    if (!(loadBoardID in boards)) {
                        const loadBoardPath = button.load_board.path;
                        if (loadBoardPath in path2boardID) {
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
    // Unzip the data buffer using fflate
    
    const unzipped = fflate.unzipSync(dataBuffer, {
        filter: (f) => f.size <= MAX_ENTRY_SIZE
    });

    // Find the manifest file in the unzipped data
    const manifestFile = Object.keys(unzipped).find(key => key.endsWith("manifest.json"));

    if (!manifestFile) {
        throw new Error("Manifest file not found in OBZ.");
    }
    // Parse the manifest JSON
    let manifest;
    try {
        const manifestJSON = JSON.parse(fflate.strFromU8(unzipped[manifestFile]));
        manifest = OBManifest.make(manifestJSON);
    } catch(e) {
        throw new Error("Failed to parse manifest.");
    }

   

    // Load the boards, images, and sounds from the unzipped data
    const boards = {};
    for (const [boardID, boardPath] of Object.entries(manifest.paths.boards)) {
        const boardFile = Object.keys(unzipped).find(key => key.endsWith(boardPath));
        if (!boardFile) {
            throw new Error(`Board file not found for board ID ${boardID}.`);
        }
        const boardJSON = JSON.parse(fflate.strFromU8(unzipped[boardFile]));
        boards[boardID] = OBBoard.make(boardJSON);
    }

    return {
        manifest,
        boards,
    }
}


function getNewBoardID() {
    const boardsRef = fstore.collection(BOARD_COLLECTION);
    return boardsRef.doc().id;
}


/**
 * @param {Object<string, OBBoard>} oldBoards - The mapping of old board IDs to their corresponding OBBoard objects.
 * @returns {Object<string, OBBoard>} A mapping of new board IDs to their corresponding OBBoard objects with updated IDs.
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
                if (oldLinkedID in oldID2NewID) {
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
    const nB = Object.keys(boards).length;
    specifiedRootBoards = Array.isArray(specifiedRootBoards) ? specifiedRootBoards : [];

    let getLinkedBoards = id => (boards[id]?.linkedBoards ?? []).map(b => b.id)
    

    let allBoardIDs = Object.keys(boards);
    
    // Create a mapping of topics that lead to each topic (i.e., parent connections)
    let boardsThatLeadTo = {}
    for (const boardID in boards) {
        const linkedBoards = getLinkedBoards(boardID);

        for (const linkedBoardID of linkedBoards) {
            if (!(linkedBoardID in boards)) {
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
    let pathesPerRoot = rootBoards.map(id => {
        const pathGroup = {[id]: [id]};

        let getPath = (boardID) => {
            let p = getBoardsThatLeadTo(boardID)
                .filter(id => id in pathGroup)
                .map(id => pathGroup[id]);

            if (p.length === 0) {
                throw new Error("No path found for " + boardID);
            }
              
            let bestPath = p.reduce((a, b) => a.length <= b.length ? a : b, p[0]);
            
            return [...bestPath, boardID];
        }

        for (const id2 of G.breadthFirstSearch(id, false)) {
            if (id2 in boards) {
                pathGroup[id2] = getPath(id2);
            }
        }

        return pathGroup
    });
    

    const finalTopicPaths = {}
    for (const boardID in boards) {
        const pGroups = pathesPerRoot.filter(paths => boardID in paths);
        // If there are multiple paths to the same topic, 
        // we need to decide which one to keep as the final path.
        if (pGroups.length > 1) {
            // console.log("Multiple path groups found for boardID:", boardID);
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



function generateUploadDataFromOBZ(dataBuffer, pathRoot, owner) {

    pathRoot = Path.parse(pathRoot);

    const setData = parseOBZ(dataBuffer);

    setData.manifest.normaliseLoadBoardID(setData.boards)
    
   
    const oldRoot = setData.manifest.rootID;
    const [newBoards, old2new] = assignNewIDs(setData.boards);
    const newRoot = old2new[oldRoot];
    const [paths, roots] = getPaths(newBoards, [newRoot]);

    
    let getButtonLabelThatLinks = (id1, id2) => {
        const dest = newBoards[id2];
        let name = crypto.randomUUID();
        if (dest.name && dest.name.length > 0 && dest.name != "empty board") {
            name = dest.name;
        } else {
            const board = newBoards[id1];
            const button = board.buttons.find(button => button.load_board?.id === id2);
            if (button) {
                name = button.label || button.id;
            }
        }
        return name;
    }

    const metadata = {}
    const boards = {}
    const pathBoardList = [];
    const oneRoot = roots.size === 1;
    const pagePaths = {}
    for (let boardID in paths) {
        const pagePathParts = []
        const path = paths[boardID];

        if (!oneRoot) {
            const root = newBoards[path[0]];
            const rootName = root.name || root.id
            pagePathParts.push(rootName);
        }

        for (let i = 1; i < path.length; i++) {
            const label = getButtonLabelThatLinks(path[i - 1], path[i]);
            pagePathParts.push(label);
        }

        let pagePath = pathRoot.join(new Path(pagePathParts)).toString();
        let prefix = "";
        let count = 1;
        while ((pagePath + prefix) in pagePaths) prefix = count++;
        pagePath += prefix;
        pagePaths[pagePath] = true;

        pathBoardList.push([boardID, pagePath]);
        metadata[boardID] = OBFileMetadata.make({
            path: pagePath,
            owner,
            isDirectory: false,
        });
        boards[boardID] = newBoards[boardID];
    }

    // Create directories for path parts
    for (let i = 1; i <= (pathRoot.length - (oneRoot ? 1 : 0)); i++) {
        let dirPath = pathRoot.slice(0, i);
        const id = getNewBoardID()
        metadata[id] = OBFileMetadata.make({
            path: dirPath.toString(),
            owner,
            isDirectory: true,
        });
    }

    return { metadata, boards, roots};
}


async function uploadOBZ(dataBuffer, pathRoot, owner, debug = false) {
    if (debug) {
        console.log("Debug mode on");
    }
    const { metadata, boards, roots } = generateUploadDataFromOBZ(dataBuffer, pathRoot, owner);

    // Check for duplicate paths
    await Promise.all(Object.entries(metadata).map(async ([id, {path, isDirectory}]) => {
        const doc = await getDocByPath(path, owner);
        console.log(doc.docs.length, path)
        if (doc.docs.length) {
            let meta = doc.docs[0].data();
            if (!meta.deletedAt) {
                if (isDirectory) {
                    delete metadata[id]
                    if (debug) console.log(`DELETED: ${id}: ${path}(dir)`);
                } else {
                    throw new Error(`Duplicate file path: ${path}`);
                }
            }
        }
    }))

    if (debug) {
        console.log(Object.entries(metadata).map(([id, m]) => `${m.isDirectory ? "D - " : "B - "}${roots.has(id) ? `[${id}]` : ` ${id} `}: ${m.path}`).join("\n"));
    } else {
        await uploadBoardSetToStorage(metadata, boards);
    }
}


module.exports = {
    parseOBZ,
    getPaths,
    assignNewIDs,
    GraphGeneric,
    boardPathToButtonPath,
    getNewBoardID,
    getDocByPath,

    uploadOBZ,
}