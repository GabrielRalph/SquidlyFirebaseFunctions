const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

process.env.FIREBASE_CONFIG ??= JSON.stringify({
	projectId: "demo-squidly-2fe27",
	databaseURL: "https://demo-squidly-2fe27-default-rtdb.firebaseio.com",
	storageBucket: "demo-squidly-2fe27.appspot.com",
});

const fflate = require("fflate");
const firebase = require("../firebase.js");
const { parseOBZ, obzToBoardSet, OBZError } = require("./obz.js");
const { BoardSetError } = require("./board-set.js");
const { uploadBoardFile } = require("./upload.js");

const uploadOBZ = (...args) => uploadBoardFile("OBZ", ...args);

const SAMPLE = path.join(__dirname, "../../function-tests/data/NavigationTest.obz");

const board = (overrides = {}) => ({
	id: "b1",
	grid: { rows: 1, columns: 1, order: [["x"]] },
	buttons: [{ id: "x", label: "X" }],
	...overrides,
});

function makeOBZ(manifest, files = { "b1.obf": board() }) {
	const entries = { "manifest.json": fflate.strToU8(JSON.stringify(manifest)) };
	for (const [name, content] of Object.entries(files)) {
		entries[name] = fflate.strToU8(typeof content === "string" ? content : JSON.stringify(content));
	}
	return Buffer.from(fflate.zipSync(entries));
}

const validManifest = { root: "b1", paths: { boards: { b1: "b1.obf" } } };

function assertOBZError(fn, message) {
	assert.throws(fn, (e) => {
		assert.ok(e instanceof OBZError, `expected OBZError, got ${e?.constructor?.name}: ${e?.message}`);
		if (message) assert.match(e.message, message);
		return true;
	});
}

describe("parseOBZ", () => {
	it("parses a valid OBZ", () => {
		const { manifest, boards } = parseOBZ(makeOBZ(validManifest));
		assert.equal(manifest.rootID, "b1");
		assert.deepEqual(Object.keys(boards), ["b1"]);
	});

	it("parses the NavigationTest sample", { skip: !fs.existsSync(SAMPLE) }, () => {
		const { boards } = parseOBZ(fs.readFileSync(SAMPLE));
		assert.equal(Object.keys(boards).length, 3);
	});

	const hostile = {
		"missing buffer": [undefined, /No OBZ file/],
		"empty buffer": [Buffer.alloc(0), /No OBZ file/],
		"not a zip": [Buffer.from("not a zip"), /Invalid OBZ file/],
		"no manifest": [Buffer.from(fflate.zipSync({ "b1.obf": fflate.strToU8("{}") })), /Manifest file not found/],
		"manifest not JSON": [Buffer.from(fflate.zipSync({ "manifest.json": fflate.strToU8("{nope") })), /Failed to parse manifest/],
		"manifest missing paths": [makeOBZ({ root: "b1" }), /Failed to parse manifest/],
		"paths.boards null": [makeOBZ({ root: "b1", paths: { boards: null } }), /paths.boards must be an object/],
		"paths.boards string": [makeOBZ({ root: "b1", paths: { boards: "" } }), /paths.boards must be an object/],
		"paths.boards number": [makeOBZ({ root: "b1", paths: { boards: 5 } }), /paths.boards must be an object/],
		"no boards": [makeOBZ({ root: "b1", paths: { boards: {} } }), /no boards/],
		"root not a board": [makeOBZ({ root: "zzz", paths: { boards: { b1: "b1.obf" } } }), /Root board not found/],
		"__proto__ board id": [makeOBZ({ root: "__proto__", paths: { boards: { __proto__: "b1.obf" } } }), null],
		"board path not a string": [makeOBZ({ root: "b1", paths: { boards: { b1: 5 } } }), /Board file not found/],
		"board path empty": [makeOBZ({ root: "b1", paths: { boards: { b1: "" } } }), /Board file not found/],
		"board path is a suffix only": [makeOBZ({ root: "b1", paths: { boards: { b1: "1.obf" } } }), /Board file not found/],
		"board not JSON": [makeOBZ(validManifest, { "b1.obf": "{nope" }), /Failed to parse board b1/],
		"board not an object": [makeOBZ(validManifest, { "b1.obf": "42" }), /rows and columns/],
		"grid too large": [makeOBZ(validManifest, { "b1.obf": board({ grid: { rows: 2000, columns: 2000, order: [] } }) }), /between 1 and 20/],
		"grid zero": [makeOBZ(validManifest, { "b1.obf": board({ grid: { rows: 0, columns: 1, order: [] } }) }), /between 1 and 20/],
		"grid fractional": [makeOBZ(validManifest, { "b1.obf": board({ grid: { rows: 1.5, columns: 1, order: [] } }) }), /between 1 and 20/],
		"buttons not an array": [makeOBZ(validManifest, { "b1.obf": board({ buttons: {} }) }), /Failed to parse board b1/],
	};
	for (const [name, [input, message]] of Object.entries(hostile)) {
		it(`throws OBZError: ${name}`, () => assertOBZError(() => parseOBZ(input), message));
	}

	it("ignores a 'length' key in an object-shaped grid order", () => {
		const { boards } = parseOBZ(makeOBZ(validManifest, {
			"b1.obf": board({ grid: { rows: 1, columns: 1, order: { length: 50_000_000, 0: ["x"] } } }),
		}));
		assert.deepEqual(boards.b1.grid.order, [["x"]]);
	});

	it("rejects oversized entries using the uncompressed size", () => {
		const zip = fflate.zipSync({ "manifest.json": new Uint8Array(21 * 1024 * 1024) }, { level: 9 });
		assert.ok(zip.length < 1024 * 1024);
		assertOBZError(() => parseOBZ(Buffer.from(zip)), /OBZ entry too large/);
	});
});

function mockFirestore(t, { existingPaths = [], queryError = null, setError = null } = {}) {
	let n = 0;
	const query = (path) => ({
		where: () => query(path),
		get: async () => {
			if (queryError) throw queryError;
			const docs = existingPaths.filter((p) => p === path).map(() => ({ data: () => ({ deletedAt: false }) }));
			return { empty: docs.length === 0, docs };
		},
	});
	t.mock.method(firebase.fstore, "collection", () => ({
		doc: (id) => ({
			id: id ?? `id${n++}`,
			set: async () => { if (setError) throw setError; },
		}),
		where: (_field, _op, path) => query(path),
	}));
	t.mock.method(firebase.sb, "file", () => ({ save: async () => {} }));
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", () => {});
}

describe("obzToBoardSet", () => {
	it("returns the boards keyed by ID and the root ID", () => {
		const { boards, rootID } = obzToBoardSet(makeOBZ(validManifest));
		assert.equal(rootID, "b1");
		assert.deepEqual(Object.keys(boards), ["b1"]);
	});
});

describe("uploadBoardFile (OBZ)", () => {
	const assertRejectsOBZ = (promise, message, ErrorClass = BoardSetError) =>
		assert.rejects(promise, (e) => {
			assert.ok(e instanceof ErrorClass, `expected ${ErrorClass.name}, got ${e?.constructor?.name}: ${e?.message}`);
			if (message) assert.match(e.message, message);
			return true;
		});

	it("uploads a valid OBZ", async (t) => {
		mockFirestore(t);
		await uploadOBZ(makeOBZ(validManifest), "Imports\\Test", "u1");
	});

	it("rejects a missing owner or invalid path root", async (t) => {
		mockFirestore(t);
		await assertRejectsOBZ(uploadOBZ(makeOBZ(validManifest), "Imports", ""), /no owner/);
		await assertRejectsOBZ(uploadOBZ(makeOBZ(validManifest), 42, "u1"), /invalid destination/);
	});

	it("rejects an unknown type", async (t) => {
		mockFirestore(t);
		await assertRejectsOBZ(uploadBoardFile("PDF", makeOBZ(validManifest), "Imports", "u1"), /Unsupported file type/);
	});

	it("passes parse errors through as OBZError", async (t) => {
		mockFirestore(t);
		await assertRejectsOBZ(uploadOBZ(Buffer.from("junk"), "Imports", "u1"), /Invalid OBZ file/, OBZError);
	});

	it("rejects a duplicate board path", async (t) => {
		mockFirestore(t, { existingPaths: ["Imports\\Test"] });
		await assertRejectsOBZ(uploadOBZ(makeOBZ(validManifest), "Imports\\Test", "u1"), /Duplicate file path/);
	});

	it("aggregates failed board uploads instead of resolving", async (t) => {
		mockFirestore(t);
		t.mock.method(firebase.sb, "file", () => ({ save: async () => { throw new Error("storage down"); } }));
		await assert.rejects(uploadOBZ(makeOBZ(validManifest), "Imports\\Test", "u1"), (e) => {
			assert.ok(e instanceof BoardSetError);
			assert.ok(e.cause instanceof AggregateError);
			assert.match(e.cause.message, /1 of \d+ boards failed/);
			return true;
		});
	});

	it("wraps Firestore query failures", async (t) => {
		const cause = new Error("UNAVAILABLE");
		mockFirestore(t, { queryError: cause });
		await assertRejectsOBZ(uploadOBZ(makeOBZ(validManifest), "Imports\\Test", "u1"), /Please try again/);
	});

	it("reports failed board writes instead of resolving", async (t) => {
		mockFirestore(t, { setError: new Error("PERMISSION_DENIED") });
		await assert.rejects(uploadOBZ(makeOBZ(validManifest), "Imports\\Test", "u1"), (e) => {
			assert.ok(e instanceof BoardSetError);
			assert.match(e.message, /Some boards may not have been saved/);
			assert.ok(e.cause instanceof Error);
			return true;
		});
	});
});
