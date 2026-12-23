const { fstore, FieldValue, FileStatus, sb } = require("../firebase.js");
const { onCall } = require("firebase-functions/https");
const { validateData, isNonNullObject } = require("../Shared/shared.js");
const { 
    BOARD_COLLECTION, DRAFT_COLLECTION, 
    isAuthenticated, 
    parseBoardObject, isOwner, uploadBoardToStorage 
} = require("./shared.js");
const { BoardSetError } = require("./board-set.js");
const { UPLOAD_TYPES, isUploadType, uploadBoardFile } = require("./upload.js");
const { debug, error: logError } = require("firebase-functions/logger");
const UPLOAD_NAME = /^[0-9a-f-]{36}\.([a-z]+)$/;

const UPDATE_BOARD_VALIDATORS = [
    isAuthenticated,
    ({data}) => { if (!isNonNullObject(data)) {return "No data provided."; } },
    ({data: {boardID}}) => {if (!boardID || typeof boardID !== "string" || boardID.length === 0) { return "No board ID provided." }},

    ({data, auth: {uid}}) => {
        data.status = new FileStatus(uid, data.boardID, {
            step: 0,
        })
    },
    
    async ({data, auth: {uid}}) => {
        const [owner, metadata] = await isOwner(uid, data.boardID);
        data.metadata = metadata;
        if (metadata === null) {
            return "No board metadata found.";
        } else if (!owner) {
            return "User does not have permission to update this board.";
        } else {
            await data.status.update({step: 2})
        }
    },
    
    async ({data}) => {
        const draft = fstore.collection(DRAFT_COLLECTION).doc(data.boardID);
        const draftDoc = await draft.get();
        if (!draftDoc.exists) {
            return "No board data exists for this board ID.";
        } else {
            await data.status.update({step: 3})
        }
        let boardJSON = draftDoc.data().board;

        try {
            data.board = JSON.parse(boardJSON);
        } catch (e) {
            return "Failed to deserialize board data: " + e.message;
        }
        
        if (isNonNullObject(data.board)) {
            data.board.id = data.boardID;
        } else {
            return "Draft board data is invalid.";
        }
    },
    async ({data}) => await parseBoardObject(data),

    async ({data: {status, boardID, encoded}}) => {
        try {
            await status.update({step: 4})
            await uploadBoardToStorage(boardID, encoded);
        } catch (e) {
            return "Failed to upload board data to storage: " + e.message;
        }
    },

    /**
     * @param {{data: {boardID: string, status: FileStatus}}} - The data object containing boardID and status.
     */
    async ({data: {boardID, status}}) => {
        try {
            await status.update({step: 5})
            await fstore.collection(BOARD_COLLECTION).doc(boardID).update({
                updatedAt: FieldValue.serverTimestamp()
            });
            await status.clear();
        } catch (e) {
            return "Failed to update board metadata in Firestore: " + e.message;
        }
    }
]

const UPLOAD_VALIDATOR = [
    isAuthenticated,
    ({data}) => { if (!isNonNullObject(data)) {return "No data provided."; } },
    ({data}) => { if (!isUploadType(data.type)) return "Unsupported file type."; },
    ({data}) => { if (!data?.pathRoot) {return "No path root."; } },
    ({data}) => { if (typeof data.pathRoot !== "string" || data.pathRoot.trim().length === 0) return "Invalid path."; },
    ({data}) => {
        const match = typeof data.fileName === "string" ? UPLOAD_NAME.exec(data.fileName) : null;
        if (!match || match[1] !== UPLOAD_TYPES[data.type].extension) return "Invalid upload.";
    },
]

module.exports = {
    steps: UPDATE_BOARD_VALIDATORS,

    update: onCall({
        region: "australia-southeast1",
        memory: "512MiB"
    }, async (res) => {
        let result = {errors: [], success: false};
        if (await validateData(res, UPDATE_BOARD_VALIDATORS, result.errors)) {
            result.success = true;
        }
        return result;
    }),

    upload: onCall({ 
        region: "australia-southeast1", 
        memory: "2GiB",
        timeoutSeconds: 300
    }, async (req) => {
        let errors = [];
        let rootID = null;
        if (await validateData(req, UPLOAD_VALIDATOR, errors)) {
            const file = sb.file(`obz-uploads/${req.auth.uid}/${req.data.fileName}`);
            try {
                const [exists] = await file.exists();
                if (!exists) {
                    errors.push("No uploaded file found.");
                } else {
                    const [buf] = await file.download();
                    rootID = await uploadBoardFile(req.data.type, buf, req.data.pathRoot, req.auth.uid);
                }
            } catch (e) {
                if (e instanceof BoardSetError) {
                    errors.push(e.message);
                } else {
                    logError(`${req.data.type} upload error`, e);
                    errors.push("Upload failed.");
                }
            } finally {
                await file.delete().catch(() => {});
            }
        }

        return { errors, rootID };
    })
}