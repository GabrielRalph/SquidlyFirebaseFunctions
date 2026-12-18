const MAX_GRID_SIZE = 20;

export const DEFAULT_SYMBOL_SETS = [
	"ARASAAC",
	"MULBERRY",
	"JELLOW",
	"PUBLIC",
	"PRIVATE",
];

const FORMAT_TO_CONTENT_TYPE = {
	bmp: "image/bmp",
	jpeg: "image/jpeg",
	jpg: "image/jpeg",
	heic: "image/heic",
	heif: "image/heic",
	png: "image/png",
	svg: "image/svg+xml",
	webp: "image/webp",
};

function newID() {
	return Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
}

function pickFirstValidSymbol(results) {
	if (!Array.isArray(results)) {
		return null;
	}
	return (
		results.find(
			(item) => typeof item?.url === "string" && item.url.trim().length > 0,
		) ?? null
	);
}

export async function convertOpenBoard(draft, { searchSymbols, uid } = {}) {
	const { rows, columns } = draft.grid;
	// Bound each axis too: zero-column grids can still allocate rows.
	if (
		rows > MAX_GRID_SIZE ||
		columns > MAX_GRID_SIZE ||
		rows * columns > MAX_GRID_SIZE * MAX_GRID_SIZE
	) {
		throw new RangeError(
			"Board grid exceeds the 20-cell or per-axis limit",
		);
	}
	if (draft.buttons.length > rows * columns) {
		throw new RangeError("Board contains more buttons than grid cells");
	}
	if (typeof searchSymbols !== "function") {
		throw new TypeError("searchSymbols function is required");
	}

	const uniqueQueries = new Map();
	for (const button of draft.buttons) {
		const trimmed = button.image.search_keyword.trim();
		const key = trimmed.toLowerCase();
		if (!uniqueQueries.has(key)) {
			uniqueQueries.set(key, trimmed);
		}
	}

	// shortcut: one vector lookup per unique keyword with no cross-request cache; add a cache or concurrency cap if boards exceed ~25 unique buttons.
	const resolvedByKey = new Map(
		await Promise.all(
			Array.from(uniqueQueries.entries(), async ([key, query]) => {
				const results = await searchSymbols(query, uid);
				const match = pickFirstValidSymbol(results);
				if (!match) {
					throw new Error(`No icon found for keyword: "${query}"`);
				}
				return [key, match];
			}),
		),
	);

	const images = [];
	const imageIds = new Set();
	const buttons = draft.buttons.map(({ image, ...button }, index) => {
		const name = button.label?.trim() || `image-${index + 1}`;
		let imageId = name;
		let suffix = 2;
		while (imageIds.has(imageId)) {
			imageId = `${name}-${suffix++}`;
		}
		imageIds.add(imageId);

		const key = image.search_keyword.trim().toLowerCase();
		const match = resolvedByKey.get(key);
		const imageEntry = {
			id: imageId,
			name,
			search_keyword: image.search_keyword,
			url: match.url.trim(),
		};
		if (typeof match.width === "number" && Number.isFinite(match.width)) {
			imageEntry.width = match.width;
		}
		if (typeof match.height === "number" && Number.isFinite(match.height)) {
			imageEntry.height = match.height;
		}
		const contentType = FORMAT_TO_CONTENT_TYPE[match.format];
		if (contentType) {
			imageEntry.content_type = contentType;
		}
		if (match.licence !== undefined && match.licence !== null) {
			imageEntry.license = match.licence;
		}

		images.push(imageEntry);
		return { ...button, id: newID(), image_id: imageId };
	});

	return {
		...draft,
		id: newID(),
		format: "open-board-0.1",
		buttons,
		images,
		grid: {
			...draft.grid,
			order: Array.from({ length: rows }, (_, row) =>
				Array.from(
					{ length: columns },
					(_, column) => buttons[row * columns + column]?.id ?? null,
				),
			),
		},
	};
}
