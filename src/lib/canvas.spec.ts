import { describe, it, expect, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto?.randomUUID) {
	Object.defineProperty(globalThis.crypto, 'randomUUID', {
		value: webcrypto.randomUUID.bind(webcrypto),
		configurable: true
	});
}

import {
	db,
	createNote,
	getOrCreateFolderCanvas,
	getCanvasItems,
	addCanvasEdge,
	addCanvasElement,
	addNoteToCanvas,
	deleteCanvasPermanently,
	updateCanvasBowls,
	updateCanvasItemPosition,
	removeCanvasItem,
	deleteNote
} from './db';

describe('Canvas DB', () => {
	beforeEach(async () => {
		await db.notes.clear();
		await db.canvases.clear();
		await db.canvasEdges.clear();
		await db.canvasElements.clear();
		await db.canvasItems.clear();
		await db.deskDeletions.clear();
	});

	it('creates one canvas per folder and reuses it', async () => {
		const a = await getOrCreateFolderCanvas('Ideas');
		const b = await getOrCreateFolderCanvas('Ideas');
		expect(a.id).toBe(b.id);
		expect(a.folder).toBe('Ideas');
	});

	it('adds notes as cards without duplicating', async () => {
		const note = await createNote({ title: 'Card', folder: 'Ideas' });
		const canvas = await getOrCreateFolderCanvas('Ideas');
		const first = await addNoteToCanvas(canvas.id, note.id);
		const second = await addNoteToCanvas(canvas.id, note.id);
		expect(first.id).toBe(second.id);
		const items = await getCanvasItems(canvas.id);
		expect(items).toHaveLength(1);
	});

	it('rejects concurrent duplicate placements via unique index', async () => {
		const note = await createNote({ title: 'Race', folder: 'Ideas' });
		const canvas = await getOrCreateFolderCanvas('Ideas');
		const [a, b] = await Promise.all([
			addNoteToCanvas(canvas.id, note.id, { x: 0, y: 0 }),
			addNoteToCanvas(canvas.id, note.id, { x: 50, y: 50 })
		]);
		expect(a.id).toBe(b.id);
		expect(await getCanvasItems(canvas.id)).toHaveLength(1);
	});

	it('updates card position and removes cards', async () => {
		const note = await createNote({ title: 'Move me', folder: 'Ideas' });
		const canvas = await getOrCreateFolderCanvas('Ideas');
		const item = await addNoteToCanvas(canvas.id, note.id, { x: 10, y: 20 });
		await updateCanvasItemPosition(item.id, { x: 100, y: 200 });
		const updated = (await getCanvasItems(canvas.id))[0];
		expect(updated.x).toBe(100);
		expect(updated.y).toBe(200);
		await removeCanvasItem(item.id);
		expect(await getCanvasItems(canvas.id)).toHaveLength(0);
	});

	it('persists bowl membership on the canvas', async () => {
		const first = await createNote({ title: 'First', folder: 'Ideas' });
		const second = await createNote({ title: 'Second', folder: 'Ideas' });
		const canvas = await getOrCreateFolderCanvas('Ideas');
		const firstItem = await addNoteToCanvas(canvas.id, first.id);
		const secondItem = await addNoteToCanvas(canvas.id, second.id);
		const bowl = {
			id: crypto.randomUUID(),
			name: 'Research',
			itemIds: [firstItem.id, secondItem.id],
			created: Date.now(),
			modified: Date.now()
		};

		await updateCanvasBowls(canvas.id, [bowl]);

		const stored = await db.canvases.get(canvas.id);
		expect(stored?.bowls).toEqual([bowl]);
	});

	it('clears canvas items when a note is deleted', async () => {
		const note = await createNote({ title: 'Gone', folder: 'Ideas' });
		const canvas = await getOrCreateFolderCanvas('Ideas');
		await addNoteToCanvas(canvas.id, note.id);
		await deleteNote(note.id);
		expect(await getCanvasItems(canvas.id)).toHaveLength(0);
	});

	it('deleteCanvasPermanently wipes every canvasId-indexed Dexie table without touching other canvases', async () => {
		const canvasScopedTables = db.tables
			.filter((table) => table.schema.indexes.some((index) => index.keyPath === 'canvasId'))
			.map((table) => table.name)
			.sort();
		expect(canvasScopedTables).toEqual([
			'canvasEdges',
			'canvasElements',
			'canvasItems',
			'deskDeletions'
		]);

		const target = await getOrCreateFolderCanvas('DeleteMe');
		const other = await getOrCreateFolderCanvas('KeepMe');
		const a = await createNote({ title: 'A', folder: 'DeleteMe' });
		const b = await createNote({ title: 'B', folder: 'DeleteMe' });
		const c = await createNote({ title: 'C', folder: 'KeepMe' });
		const itemA = await addNoteToCanvas(target.id, a.id);
		const itemB = await addNoteToCanvas(target.id, b.id);
		await addNoteToCanvas(other.id, c.id);
		await addCanvasEdge(target.id, itemA.id, itemB.id);
		await addCanvasElement({
			id: 'arrow-target',
			canvasId: target.id,
			version: 1,
			kind: 'arrow',
			start: { type: 'item', itemId: itemA.id, anchor: 'right' },
			end: { type: 'point', x: 300, y: 100 },
			zIndex: 1,
			created: 1,
			modified: 1
		});
		await db.deskDeletions.put({
			id: `item:${target.id}:gone`,
			kind: 'item',
			canvasId: target.id,
			noteId: 'gone',
			deletedAt: 10
		});
		await db.deskDeletions.put({
			id: `item:${other.id}:keep`,
			kind: 'item',
			canvasId: other.id,
			noteId: 'keep',
			deletedAt: 10
		});

		await deleteCanvasPermanently(target.id);

		expect(await db.canvases.get(target.id)).toBeUndefined();
		expect(await db.canvases.get(other.id)).toBeDefined();
		for (const tableName of canvasScopedTables) {
			expect(await db.table(tableName).where('canvasId').equals(target.id).count()).toBe(0);
		}
		expect(await db.canvasItems.where('canvasId').equals(other.id).count()).toBe(1);
		expect(await db.deskDeletions.where('canvasId').equals(other.id).count()).toBe(1);
	});
});
