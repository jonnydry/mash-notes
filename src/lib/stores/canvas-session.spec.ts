import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { addNoteToCanvas, createNote, db, getOrCreateFolderCanvas } from '#lib/db.js';
import { createCanvasSession } from './canvas-session.svelte';

if (!globalThis.crypto?.randomUUID) {
	Object.defineProperty(globalThis.crypto, 'randomUUID', {
		value: webcrypto.randomUUID.bind(webcrypto),
		configurable: true
	});
}

describe('canvas session undo', () => {
	beforeEach(async () => {
		await db.delete();
		await db.open();
	});

	it('keeps the stored modified on session cards after undoing a removed duplicate', async () => {
		const notes = [
			await createNote({ title: 'Same', body: 'text' }),
			await createNote({ title: 'Same', body: 'text' })
		];
		const notesById = new Map(notes.map((note) => [note.id, note]));
		const canvas = await getOrCreateFolderCanvas('');
		await addNoteToCanvas(canvas.id, notes[0].id, { x: 0, y: 0 });
		await addNoteToCanvas(canvas.id, notes[1].id, { x: 400, y: 0 });

		const session = createCanvasSession({
			flashToast: () => undefined,
			getNotes: () => notes,
			getNotesById: () => notesById,
			getCanvasKey: () => '',
			getSelectionIds: () => [],
			getSelectionSet: () => new Set(),
			getSelectedId: () => null,
			setSelection: () => undefined,
			selectNote: () => undefined,
			toggleSelection: () => undefined,
			deleteBlankNote: async () => undefined,
			removeNoteFromSearch: () => undefined,
			removeNoteFromLibrary: () => undefined
		});

		await session.loadContextCanvas('');
		expect(session.canvasItems).toHaveLength(2);
		const modifiedBefore = new Map(session.canvasItems.map((item) => [item.id, item.modified]));

		const removed = await session.deduplicateCanvasSelection(
			notes.map((note) => note.id),
			notesById
		);
		expect(removed.removed).toBe(1);
		const keptIds = new Set(session.canvasItems.map((item) => item.id));
		const removedId = [...modifiedBefore.keys()].find((id) => !keptIds.has(id));
		expect(removedId).toBeTruthy();

		await session.undoCanvasLayout();

		// Session cards, not IndexedDB. The database stamp already exists on main;
		// this fails when undo puts the pre-delete snapshot back into canvasItems.
		const restored = session.canvasItems.find((item) => item.id === removedId);
		expect(restored?.modified).toBeGreaterThan(modifiedBefore.get(removedId!)!);
	});

	it('keeps the stored created timestamp on session edges after undoing a removed link', async () => {
		const notes = [
			await createNote({ title: 'First', body: 'one' }),
			await createNote({ title: 'Second', body: 'two' })
		];
		const notesById = new Map(notes.map((note) => [note.id, note]));
		const canvas = await getOrCreateFolderCanvas('');
		const first = await addNoteToCanvas(canvas.id, notes[0].id, { x: 0, y: 0 });
		const second = await addNoteToCanvas(canvas.id, notes[1].id, { x: 300, y: 0 });

		const session = createCanvasSession({
			flashToast: () => undefined,
			getNotes: () => notes,
			getNotesById: () => notesById,
			getCanvasKey: () => '',
			getSelectionIds: () => [],
			getSelectionSet: () => new Set(),
			getSelectedId: () => null,
			setSelection: () => undefined,
			selectNote: () => undefined,
			toggleSelection: () => undefined,
			deleteBlankNote: async () => undefined,
			removeNoteFromSearch: () => undefined,
			removeNoteFromLibrary: () => undefined
		});

		await session.loadContextCanvas('');
		expect(await session.connectFlowEdge(first.id, second.id)).toBe(true);
		const edge = session.canvasEdges[0];
		expect(edge).toBeTruthy();
		const createdBefore = edge.created;

		await session.disconnectFlowEdge(edge.id);
		expect(session.canvasEdges).toHaveLength(0);

		await session.undoCanvasLayout();
		const restored = session.canvasEdges.find((candidate) => candidate.id === edge.id);
		const stored = await db.canvasEdges.get(edge.id);
		expect(restored?.created).toBeGreaterThan(createdBefore);
		expect(restored?.created).toBe(stored?.created);
	});

	it('keeps the stored modified timestamp on session arrows after undoing a deleted arrow', async () => {
		const notes = [await createNote({ title: 'Card', body: 'body' })];
		const notesById = new Map(notes.map((note) => [note.id, note]));
		const canvas = await getOrCreateFolderCanvas('');
		await addNoteToCanvas(canvas.id, notes[0].id, { x: 0, y: 0 });

		const session = createCanvasSession({
			flashToast: () => undefined,
			getNotes: () => notes,
			getNotesById: () => notesById,
			getCanvasKey: () => '',
			getSelectionIds: () => [],
			getSelectionSet: () => new Set(),
			getSelectedId: () => null,
			setSelection: () => undefined,
			selectNote: () => undefined,
			toggleSelection: () => undefined,
			deleteBlankNote: async () => undefined,
			removeNoteFromSearch: () => undefined,
			removeNoteFromLibrary: () => undefined
		});

		await session.loadContextCanvas('');
		expect(
			await session.createCanvasArrow(
				{ type: 'point', x: 10, y: 20 },
				{ type: 'point', x: 110, y: 20 }
			)
		).toBe(true);
		const arrow = session.canvasElements[0];
		expect(arrow).toBeTruthy();
		const modifiedBefore = arrow.modified;

		await session.deleteCanvasArrow(arrow.id);
		expect(session.canvasElements).toHaveLength(0);

		await session.undoCanvasLayout();
		const restored = session.canvasElements.find((candidate) => candidate.id === arrow.id);
		const stored = await db.canvasElements.get(arrow.id);
		expect(restored?.modified).toBeGreaterThan(modifiedBefore);
		expect(restored?.modified).toBe(stored?.modified);
	});

	it('keeps DB-stamped modified on session cards after split and mash', async () => {
		const source = await createNote({ title: 'Source', body: 'one\ntwo' });
		const fragA = await createNote({ title: 'Frag A', body: 'one' });
		const fragB = await createNote({ title: 'Frag B', body: 'two' });
		const merged = await createNote({ title: 'Merged', body: 'one\n\ntwo' });
		const notes = [source, fragA, fragB, merged];
		const notesById = new Map(notes.map((note) => [note.id, note]));
		const canvas = await getOrCreateFolderCanvas('');
		await addNoteToCanvas(canvas.id, source.id, { x: 0, y: 0 });

		const session = createCanvasSession({
			flashToast: () => undefined,
			getNotes: () => notes,
			getNotesById: () => notesById,
			getCanvasKey: () => '',
			getSelectionIds: () => [],
			getSelectionSet: () => new Set(),
			getSelectedId: () => null,
			setSelection: () => undefined,
			selectNote: () => undefined,
			toggleSelection: () => undefined,
			deleteBlankNote: async () => undefined,
			removeNoteFromSearch: () => undefined,
			removeNoteFromLibrary: () => undefined
		});

		await session.loadContextCanvas('');
		expect(await session.splitCanvasItem(source.id, [fragA, fragB], 'op-split')).toBe(true);
		for (const item of session.canvasItems) {
			const stored = await db.canvasItems.get(item.id);
			expect(item.modified).toBeTypeOf('number');
			expect(item.modified).toBe(stored?.modified);
		}

		const mashed = await session.mashCanvasItems([fragA.id, fragB.id], merged, 'op-mash', {
			x: 40,
			y: 40
		});
		expect(mashed?.modified).toBeTypeOf('number');
		const storedMash = await db.canvasItems.get(mashed!.id);
		expect(mashed?.modified).toBe(storedMash?.modified);
		expect(session.canvasItems.find((item) => item.id === mashed!.id)?.modified).toBe(
			storedMash?.modified
		);
	});
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('layout write queue', () => {
	beforeEach(async () => {
		await db.delete();
		await db.open();
	});

	function sessionFor(notes: Awaited<ReturnType<typeof createNote>>[]) {
		const notesById = new Map(notes.map((note) => [note.id, note]));
		return createCanvasSession({
			flashToast: () => undefined,
			getNotes: () => notes,
			getNotesById: () => notesById,
			getCanvasKey: () => '',
			getSelectionIds: () => [],
			getSelectionSet: () => new Set(),
			getSelectedId: () => null,
			setSelection: () => undefined,
			selectNote: () => undefined,
			toggleSelection: () => undefined,
			deleteBlankNote: async () => undefined,
			removeNoteFromSearch: () => undefined,
			removeNoteFromLibrary: () => undefined
		});
	}

	async function setup() {
		const anchorNote = await createNote({ title: 'A', body: 'x' });
		const neighborNote = await createNote({ title: 'B', body: 'y' });
		const farNote = await createNote({ title: 'C', body: 'z' });
		const canvas = await getOrCreateFolderCanvas('');
		const anchor = await addNoteToCanvas(canvas.id, anchorNote.id, {
			x: 48,
			y: 48,
			w: 400,
			h: 400
		});
		const neighbor = await addNoteToCanvas(canvas.id, neighborNote.id, {
			x: 72,
			y: 120,
			w: 220,
			h: 120
		});
		const far = await addNoteToCanvas(canvas.id, farNote.id, {
			// On the 24px grid and clear of the anchor, so the bump write is the
			// one overlapping neighbor. An off-grid card is snapped into that write.
			x: 2016,
			y: 2016,
			w: 220,
			h: 120
		});
		const session = sessionFor([anchorNote, neighborNote, farNote]);
		await session.loadContextCanvas('');
		return { anchorNote, neighborNote, farNote, anchor, neighbor, far, session };
	}

	function holdFirstCanvasWrite() {
		const originalUpdate = db.canvasItems.update.bind(db.canvasItems);
		let releaseHeld: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			releaseHeld = resolve;
		});
		const calls: string[] = [];
		let first = true;
		db.canvasItems.update = (async (...args: Parameters<typeof originalUpdate>) => {
			const patch = args[1] as { x?: number; y?: number; w?: number; h?: number };
			const label = `${args[0]}:${patch.x},${patch.y},${patch.w ?? ''},${patch.h ?? ''}`;
			if (first) {
				first = false;
				calls.push(`hold:${label}`);
				await held;
				calls.push(`release:${label}`);
				return originalUpdate(...args);
			}
			calls.push(`next:${label}`);
			return originalUpdate(...args);
		}) as typeof db.canvasItems.update;
		return {
			calls,
			release: () => releaseHeld(),
			restore: () => {
				db.canvasItems.update = originalUpdate;
			}
		};
	}

	it('drag waits behind a held bump', async () => {
		const { anchorNote, neighbor, session } = await setup();
		const held = holdFirstCanvasWrite();
		try {
			session.expandSticky(anchorNote.id);
			await vi.waitFor(() => {
				expect(held.calls.some((call) => call.startsWith('hold:'))).toBe(true);
			});
			const drag = session.handleCanvasMoveEnd([{ itemId: neighbor.id, x: 600, y: 48 }]);
			expect(session.canvasItems.find((item) => item.id === neighbor.id)?.x).toBe(600);
			await sleep(60);
			const early = held.calls.filter((call) => call.startsWith('next:'));
			held.release();
			await drag;
			expect(early).toEqual([]);
			expect((await db.canvasItems.get(neighbor.id))?.x).toBe(600);
		} finally {
			held.restore();
		}
	});

	it('compact waits behind a held bump', async () => {
		const { anchorNote, farNote, anchor, session } = await setup();
		const held = holdFirstCanvasWrite();
		try {
			session.expandSticky(anchorNote.id);
			await vi.waitFor(() => {
				expect(held.calls.some((call) => call.startsWith('hold:'))).toBe(true);
			});
			// Opening another note compacts the anchor and restores the bump.
			session.expandSticky(farNote.id);
			await sleep(60);
			const early = held.calls.filter((call) => call.startsWith('next:'));
			held.release();
			await sleep(60);
			expect(early).toEqual([]);
			expect((await db.canvasItems.get(anchor.id))?.w).toBe(220);
		} finally {
			held.restore();
		}
	});

	it('undo right after a queued drag leaves the database matching the screen', async () => {
		const { anchorNote, neighbor, session } = await setup();
		const held = holdFirstCanvasWrite();
		try {
			session.expandSticky(anchorNote.id);
			await vi.waitFor(() => {
				expect(held.calls.some((call) => call.startsWith('hold:'))).toBe(true);
			});
			const drag = session.handleCanvasMoveEnd([{ itemId: neighbor.id, x: 600, y: 48 }]);
			await sleep(5);
			const undo = session.undoCanvasLayout();
			await sleep(60);
			held.release();
			await Promise.all([drag, undo]);
			await sleep(30);
			const ui = session.canvasItems.find((item) => item.id === neighbor.id);
			const stored = await db.canvasItems.get(neighbor.id);
			expect({ x: stored?.x, y: stored?.y }).toEqual({ x: ui?.x, y: ui?.y });
		} finally {
			held.restore();
		}
	});

	it('keeps a dragged bumped card where the user put it after collapse', async () => {
		const anchorNote = await createNote({ title: 'Anchor', body: 'open' });
		const neighborNote = await createNote({ title: 'Neighbor', body: 'aside' });
		const otherNote = await createNote({ title: 'Other', body: 'stay' });
		const canvas = await getOrCreateFolderCanvas('');
		const neighbor = await addNoteToCanvas(canvas.id, neighborNote.id, {
			x: 72,
			y: 120,
			w: 220,
			h: 120
		});
		const other = await addNoteToCanvas(canvas.id, otherNote.id, {
			x: 300,
			y: 300,
			w: 220,
			h: 120
		});
		await addNoteToCanvas(canvas.id, anchorNote.id, { x: 48, y: 48, w: 400, h: 400 });
		const session = sessionFor([anchorNote, neighborNote, otherNote]);
		await session.loadContextCanvas('');

		session.expandSticky(anchorNote.id);
		const bumpedOther = session.canvasItems.find((item) => item.id === other.id);
		expect(bumpedOther?.x !== 300 || bumpedOther?.y !== 300).toBe(true);
		await session.handleCanvasMoveEnd([{ itemId: neighbor.id, x: 600, y: 48 }]);
		await session.collapseSticky();

		const uiNeighbor = session.canvasItems.find((item) => item.id === neighbor.id);
		const storedNeighbor = await db.canvasItems.get(neighbor.id);
		expect(uiNeighbor?.x).toBe(600);
		expect(uiNeighbor?.y).toBe(48);
		expect(storedNeighbor?.x).toBe(600);
		expect(storedNeighbor?.y).toBe(48);

		const uiOther = session.canvasItems.find((item) => item.id === other.id);
		const storedOther = await db.canvasItems.get(other.id);
		expect(uiOther?.x).toBe(300);
		expect(uiOther?.y).toBe(300);
		expect(storedOther?.x).toBe(300);
		expect(storedOther?.y).toBe(300);
	});

	it('undo of a drag restores a bumped card put-back spot', async () => {
		const { anchorNote, neighbor, session } = await setup();
		session.expandSticky(anchorNote.id);
		const bumped = session.canvasItems.find((item) => item.id === neighbor.id)!;
		expect(bumped.x !== 72 || bumped.y !== 120).toBe(true);
		await session.handleCanvasMoveEnd(
			[{ itemId: neighbor.id, x: 600, y: 48 }],
			[{ itemId: neighbor.id, x: bumped.x, y: bumped.y }]
		);
		await session.undoCanvasLayout();
		const afterUndo = session.canvasItems.find((item) => item.id === neighbor.id);
		expect(afterUndo?.x).toBe(bumped.x);
		expect(afterUndo?.y).toBe(bumped.y);
		await session.collapseSticky();
		const ui = session.canvasItems.find((item) => item.id === neighbor.id);
		const stored = await db.canvasItems.get(neighbor.id);
		expect(ui?.x).toBe(72);
		expect(ui?.y).toBe(120);
		expect(stored?.x).toBe(72);
		expect(stored?.y).toBe(120);
	});

	it('redo of an undone drag drops the put-back spot again', async () => {
		const { anchorNote, neighbor, session } = await setup();
		session.expandSticky(anchorNote.id);
		const bumped = session.canvasItems.find((item) => item.id === neighbor.id)!;
		await session.handleCanvasMoveEnd(
			[{ itemId: neighbor.id, x: 600, y: 48 }],
			[{ itemId: neighbor.id, x: bumped.x, y: bumped.y }]
		);
		await session.undoCanvasLayout();
		await session.redoCanvasLayout();
		await session.collapseSticky();
		const ui = session.canvasItems.find((item) => item.id === neighbor.id);
		const stored = await db.canvasItems.get(neighbor.id);
		expect(ui?.x).toBe(600);
		expect(ui?.y).toBe(48);
		expect(stored?.x).toBe(600);
		expect(stored?.y).toBe(48);
	});

	it('a drag that ends on the bumped spot keeps the put-back spot', async () => {
		const { anchorNote, neighbor, session } = await setup();
		session.expandSticky(anchorNote.id);
		const bumped = session.canvasItems.find((item) => item.id === neighbor.id)!;
		session.handleCanvasMove(neighbor.id, bumped.x + 10, bumped.y);
		session.handleCanvasMove(neighbor.id, bumped.x, bumped.y);
		await session.handleCanvasMoveEnd(
			[{ itemId: neighbor.id, x: bumped.x, y: bumped.y }],
			[{ itemId: neighbor.id, x: bumped.x, y: bumped.y }]
		);
		await session.collapseSticky();
		const ui = session.canvasItems.find((item) => item.id === neighbor.id);
		const stored = await db.canvasItems.get(neighbor.id);
		expect(ui?.x).toBe(72);
		expect(ui?.y).toBe(120);
		expect(stored?.x).toBe(72);
		expect(stored?.y).toBe(120);
	});

	it('an arrange while expanded drops bumped put-back spots', async () => {
		const { anchorNote, neighbor, session } = await setup();
		session.expandSticky(anchorNote.id);
		const bumped = session.canvasItems.find((item) => item.id === neighbor.id)!;
		await session.handleCanvasMoveEnd(
			[{ itemId: neighbor.id, x: bumped.x + 24, y: bumped.y }],
			[{ itemId: neighbor.id, x: bumped.x, y: bumped.y }],
			{ label: 'Arrange' }
		);
		await session.collapseSticky();
		const ui = session.canvasItems.find((item) => item.id === neighbor.id);
		const stored = await db.canvasItems.get(neighbor.id);
		expect(ui?.x).toBe(bumped.x + 24);
		expect(ui?.y).toBe(bumped.y);
		expect(stored?.x).toBe(bumped.x + 24);
		expect(stored?.y).toBe(bumped.y);
	});

	it('undo after collapse does not restore a put-back spot for a closed expand', async () => {
		const { anchorNote, neighbor, session } = await setup();
		session.expandSticky(anchorNote.id);
		const bumped = session.canvasItems.find((item) => item.id === neighbor.id)!;
		await session.handleCanvasMoveEnd(
			[{ itemId: neighbor.id, x: 600, y: 48 }],
			[{ itemId: neighbor.id, x: bumped.x, y: bumped.y }]
		);
		await session.collapseSticky();
		const parked = session.canvasItems.find((item) => item.id === neighbor.id);
		expect(parked?.x).toBe(600);
		expect(parked?.y).toBe(48);

		await session.undoCanvasLayout();
		const afterUndo = session.canvasItems.find((item) => item.id === neighbor.id);
		expect(afterUndo?.x).toBe(bumped.x);
		expect(afterUndo?.y).toBe(bumped.y);
		expect(session.bumpRestore).toBeNull();

		// New note collapses even when nothing is expanded.
		await session.collapseSticky();
		const ui = session.canvasItems.find((item) => item.id === neighbor.id);
		const stored = await db.canvasItems.get(neighbor.id);
		expect(ui?.x).toBe(bumped.x);
		expect(ui?.y).toBe(bumped.y);
		expect(stored?.x).toBe(bumped.x);
		expect(stored?.y).toBe(bumped.y);

		await session.redoCanvasLayout();
		expect(session.bumpRestore).toBeNull();
		await session.collapseSticky();
		const afterRedo = session.canvasItems.find((item) => item.id === neighbor.id);
		const storedRedo = await db.canvasItems.get(neighbor.id);
		expect(afterRedo?.x).toBe(600);
		expect(afterRedo?.y).toBe(48);
		expect(storedRedo?.x).toBe(600);
		expect(storedRedo?.y).toBe(48);
	});

	it('resize waits behind a held bump', async () => {
		const { anchorNote, neighbor, session } = await setup();
		const held = holdFirstCanvasWrite();
		try {
			session.expandSticky(anchorNote.id);
			await vi.waitFor(() => {
				expect(held.calls.some((call) => call.startsWith('hold:'))).toBe(true);
			});
			const resize = session.handleCanvasResizeEnd(neighbor.id, 300, 180);
			await sleep(60);
			const early = held.calls.filter((call) => call.startsWith('next:'));
			held.release();
			await resize;
			expect(early).toEqual([]);
			const stored = await db.canvasItems.get(neighbor.id);
			expect({ w: stored?.w, h: stored?.h }).toEqual({ w: 300, h: 180 });
		} finally {
			held.restore();
		}
	});

	it('auto-resize waits behind a held bump', async () => {
		const { anchorNote, anchor, session } = await setup();
		const held = holdFirstCanvasWrite();
		try {
			session.expandSticky(anchorNote.id);
			await vi.waitFor(() => {
				expect(held.calls.some((call) => call.startsWith('hold:'))).toBe(true);
			});
			const autoResize = session.handleCanvasAutoResize(anchor.id, 420, 440);
			await sleep(60);
			const early = held.calls.filter((call) => call.startsWith('next:'));
			held.release();
			await autoResize;
			expect(early).toEqual([]);
			const stored = await db.canvasItems.get(anchor.id);
			expect({ w: stored?.w, h: stored?.h }).toEqual({ w: 420, h: 440 });
		} finally {
			held.restore();
		}
	});

	it('dropping an existing note waits behind a held bump', async () => {
		const { anchorNote, neighborNote, neighbor, session } = await setup();
		const held = holdFirstCanvasWrite();
		try {
			session.expandSticky(anchorNote.id);
			await vi.waitFor(() => {
				expect(held.calls.some((call) => call.startsWith('hold:'))).toBe(true);
			});
			const drop = session.handleDropNotes([neighborNote.id], 640, 120);
			await sleep(60);
			const early = held.calls.filter((call) => call.startsWith('next:'));
			held.release();
			await drop;
			expect(early).toEqual([]);
			const stored = await db.canvasItems.get(neighbor.id);
			expect({ x: stored?.x, y: stored?.y }).toEqual({ x: 640, y: 120 });
		} finally {
			held.restore();
		}
	});
});
