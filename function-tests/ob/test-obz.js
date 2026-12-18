const { parseOBZ, assignNewIDs, getPaths, getNewBoardID, getDocByPath, uploadOBZ } = require("../../functions/OBBoards/obz");
const fs = require("fs");
const { Path, OBFileMetadata, uploadBoardSetToStorage} = require("../../functions/OBBoards/shared");
const path = require("path");

async function test(file = "./data/unity60.obz", pathRoot = new Path(["Unity", "Unity 60"])) {
    console.log("Uploading");
    await uploadOBZ(fs.readFileSync(file), pathRoot, "squidly", true);
}


test(
    "./data/u14x14.obz",
    new Path(["CBoardTest"])
).then(() => {
    console.log("Test complete");
    process.exit(0);
}).catch(e => {
    console.error(e);
    process.exit(1);
}); 