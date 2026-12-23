const assert = require("node:assert/strict");
const { describe, it } = require("node:test");

process.env.FIREBASE_CONFIG ??= JSON.stringify({
	projectId: "demo-squidly-2fe27",
	databaseURL: "https://demo-squidly-2fe27-default-rtdb.firebaseio.com",
	storageBucket: "demo-squidly-2fe27.appspot.com",
});

const fflate = require("fflate");
const { parseGridset, gridsetToBoardSet, GridsetError } = require("./gridset.js");
const { BoardSetError, generateUploadData } = require("./board-set.js");

// 1x1 transparent PNG.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

const grid = (guid, cells) => `\uFEFF<?xml version="1.0" encoding="utf-8"?>
<Grid>
  <GridGuid>${guid}</GridGuid>
  <ColumnDefinitions><ColumnDefinition/><ColumnDefinition/></ColumnDefinitions>
  <RowDefinitions><RowDefinition/></RowDefinitions>
  <Cells>${cells}</Cells>
</Grid>`;

function makeGridset(extra = {}) {
	const files = {
		"Settings0/settings.xml": `<GridSetSettings><StartGrid>Home</StartGrid><Language>en-GB</Language></GridSetSettings>`,
		"Settings0/Styles/style.xml": `<StyleData><Styles><Style Key="Actions"><BackColour>#FFCC00FF</BackColour></Style></Styles></StyleData>`,
		"Grids/Food/grid.xml": grid("food-guid", `
			<Cell><Content><CaptionAndImage><Caption>Apple</Caption></CaptionAndImage></Content></Cell>
			<Cell X="1"><Content><Commands><Command ID="Jump.Back"/></Commands><CaptionAndImage><Caption>Back</Caption></CaptionAndImage></Content></Cell>`),
		"Grids/Home/grid.xml": grid("home-guid", `
			<Cell><Content>
				<Commands><Command ID="Jump.To"><Parameter Key="grid">Food</Parameter></Command></Commands>
				<CaptionAndImage><Caption>Food</Caption><Image>.png</Image></CaptionAndImage>
				<Style><BasedOnStyle>Actions</BasedOnStyle></Style>
			</Content></Cell>
			<Cell X="1"><Content>
				<Commands><Command ID="Action.InsertText"><Parameter Key="text"><p><s><r>hello</r></s><s><r><![CDATA[ ]]></r></s><s><r>there</r></s></p></Parameter></Command></Commands>
				<CaptionAndImage><Caption>Hi</Caption></CaptionAndImage>
			</Content></Cell>`),
		"Grids/Home/0-0.png": PNG,
		...extra,
	};
	const entries = {};
	for (const [name, content] of Object.entries(files)) {
		entries[name] = typeof content === "string" ? fflate.strToU8(content) : content;
	}
	return Buffer.from(fflate.zipSync(entries));
}

describe("parseGridset", () => {
	it("parses grids, links, styles, rich text and images", () => {
		const boards = parseGridset(makeGridset());
		assert.deepEqual(boards.map((b) => b.id), ["home-guid", "food-guid"]);

		const [home, food] = boards;
		assert.equal(home.locale, "en-GB");
		assert.deepEqual(home.grid.order, [["cell_0_0", "cell_1_0"]]);

		const foodButton = home.buttons.find((b) => b.id === "cell_0_0");
		assert.equal(foodButton.load_board.id, "food-guid");
		assert.equal(foodButton.background_color, "#ffcc00");

		const hi = home.buttons.find((b) => b.id === "cell_1_0");
		assert.deepEqual({ ...hi.actions[0] }, { mode: "insert_text", value: "hello there" });

		assert.equal(home.images.length, 1);
		assert.equal(home.images[0].width, 1);
		assert.match(home.images[0].data, /^data:image\/png;base64,iVBOR/);

		assert.equal(food.buttons.length, 2);
	});

	it("gives a board set with the start grid as root", () => {
		const { boards, rootID } = gridsetToBoardSet(makeGridset());
		assert.equal(rootID, "home-guid");
		assert.deepEqual(Object.keys(boards).sort(), ["food-guid", "home-guid"]);
	});

	it("skips a malformed grid", (t) => {
		t.mock.method(console, "warn", () => {});
		const boards = parseGridset(makeGridset({ "Grids/Broken/grid.xml": "<Grid><Cells>" }));
		assert.equal(boards.length, 2);
	});

	const hostile = {
		"missing buffer": [undefined, /No gridset file/],
		"not a zip": [Buffer.from("junk"), /Invalid gridset file/],
		"no grids": [Buffer.from(fflate.zipSync({ "Settings0/settings.xml": fflate.strToU8("<x/>") })), /no grids/],
	};
	for (const [name, [input, message]] of Object.entries(hostile)) {
		it(`throws GridsetError: ${name}`, () => {
			assert.throws(() => parseGridset(input), (e) => {
				assert.ok(e instanceof GridsetError && e instanceof BoardSetError);
				assert.match(e.message, message);
				return true;
			});
		});
	}
});

describe("generateUploadData (gridset)", () => {
	it("puts linked boards under the root's path", (t) => {
		const firebase = require("../firebase.js");
		let n = 0;
		t.mock.method(firebase.fstore, "collection", () => ({ doc: () => ({ id: `id${n++}` }) }));
		const { metadata, rootID } = generateUploadData(gridsetToBoardSet(makeGridset()), "Imports\\Grid", "u1");
		const paths = Object.values(metadata).map((m) => `${m.isDirectory ? "D" : "B"} ${m.path}`).sort();
		assert.deepEqual(paths, ["B Imports\\Grid", "B Imports\\Grid\\Food", "D Imports"]);
		assert.equal(metadata[rootID].path, "Imports\\Grid");
	});

	it("keeps the start grid on top when an unlinked grid jumps to it", (t) => {
		const firebase = require("../firebase.js");
		let n = 0;
		t.mock.method(firebase.fstore, "collection", () => ({ doc: () => ({ id: `id${n++}` }) }));
		const chooser = grid("chooser-guid", `
			<Cell><Content><Commands><Command ID="Jump.To"><Parameter Key="grid">Home</Parameter></Command></Commands>
			<CaptionAndImage><Caption>Start</Caption></CaptionAndImage></Content></Cell>`);
		const set = gridsetToBoardSet(makeGridset({ "Grids/Chooser/grid.xml": chooser }));
		const { metadata, rootID } = generateUploadData(set, "Imports\\Grid", "u1");
		const paths = Object.values(metadata).map((m) => `${m.isDirectory ? "D" : "B"} ${m.path}`).sort();
		assert.deepEqual(paths, ["B Imports\\Grid", "B Imports\\Grid\\Chooser", "B Imports\\Grid\\Food", "D Imports"]);
		assert.equal(metadata[rootID].path, "Imports\\Grid");
	});
});
