/**
 * Mash — Data Layer (Dexie + IndexedDB)
 *
 * Pure data layer. No imports from search.ts — the UI orchestrates search updates.
 * Dependency direction: search.ts → db.ts → (nothing)
 */

import Dexie, { type Table } from 'dexie';
import type {
	Canvas,
	CanvasBowl,
	CanvasEdge,
	CanvasElement,
	CanvasItem,
	Note,
	NoteBlob,
	Operation,
	Session,
	SessionMode,
	StampedCanvasItem
} from './types';
import { gridSlotPosition } from './canvas-geom';
import {
	canvasElementBindsItem,
	canvasElementItemIds,
	cloneCanvasElement
} from './canvas-elements';
import type { StoredDeskDeletion } from './desk-deletions';
import {
	forgetEdgeDeletion,
	forgetElementDeletion,
	forgetItem,
	rememberEdgeDeletion,
	rememberElementDeletion,
	rememberItem,
	restoredEditTime
} from './desk-deletion-record';

// =============================================================================
// DATABASE
// =============================================================================

const DB_NAME = 'mashdb-notes-v1';
export const LEGACY_SESSION_ID = 'mash-legacy-kept-session-v1';

class MashDB extends Dexie {
	notes!: Table<Note, string>;
	sessions!: Table<Session, string>;
	canvases!: Table<Canvas, string>;
	canvasItems!: Table<CanvasItem, string>;
	canvasEdges!: Table<CanvasEdge, string>;
	canvasElements!: Table<CanvasElement, string>;
	operations!: Table<Operation, string>;
	noteBlobs!: Table<NoteBlob, string>;
	deskDeletions!: Table<StoredDeskDeletion, string>;

	constructor() {
		super(DB_NAME);
		this.version(1).stores({
			notes: 'id, modified, folder, pinned, *tags'
		});
		this.version(2).stores({
			notes: 'id, modified, folder, pinned, *tags',
			canvases: 'id, folder, modified',
			canvasItems: 'id, canvasId, noteId'
		});
		this.version(3)
			.stores({
				notes: 'id, modified, folder, pinned, *tags',
				canvases: 'id, folder, modified',
				canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]'
			})
			.upgrade(async (tx) => {
				// Deduplicate any (canvasId, noteId) pairs before unique index applies.
				const table = tx.table('canvasItems');
				const all = await table.toArray();
				const seen = new Set<string>();
				const toDelete: string[] = [];
				for (const item of all) {
					const key = `${item.canvasId}::${item.noteId}`;
					if (seen.has(key)) toDelete.push(item.id);
					else seen.add(key);
				}
				if (toDelete.length > 0) await table.bulkDelete(toDelete);
			});
		this.version(4)
			.stores({
				notes: 'id, modified, folder, pinned, *tags',
				canvases: 'id, &folder, modified',
				canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]'
			})
			.upgrade(async (tx) => {
				// One canvas per folder — keep the newest, drop the rest.
				const table = tx.table('canvases');
				const all = (await table.toArray()) as Canvas[];
				const best = new Map<string, Canvas>();
				const toDelete: string[] = [];
				for (const canvas of all) {
					const prev = best.get(canvas.folder);
					if (!prev || canvas.modified > prev.modified) {
						if (prev) toDelete.push(prev.id);
						best.set(canvas.folder, canvas);
					} else {
						toDelete.push(canvas.id);
					}
				}
				if (toDelete.length > 0) {
					const items = tx.table('canvasItems');
					for (const canvasId of toDelete) {
						await items.where('canvasId').equals(canvasId).delete();
					}
					await table.bulkDelete(toDelete);
				}
			});
		this.version(5).stores({
			notes: 'id, modified, folder, pinned, *tags',
			canvases: 'id, &folder, modified',
			canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]',
			canvasEdges: 'id, canvasId, fromItemId, toItemId, &[canvasId+fromItemId+toItemId]'
		});
		this.version(6).stores({
			notes: 'id, modified, folder, pinned, deletedAt, *tags',
			canvases: 'id, &folder, modified',
			canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]',
			canvasEdges: 'id, canvasId, fromItemId, toItemId, &[canvasId+fromItemId+toItemId]'
		});
		this.version(7)
			.stores({
				notes: 'id, modified, folder, pinned, deletedAt, sessionId, scope, *tags',
				sessions: 'id, mode, status, modified, lastMeaningfulActivityAt, expiresAt, recoveryUntil',
				canvases: 'id, sessionId, folder, modified, &[sessionId+folder]',
				canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]',
				canvasEdges: 'id, canvasId, fromItemId, toItemId, &[canvasId+fromItemId+toItemId]'
			})
			.upgrade(async (tx) => {
				const notes = (await tx.table('notes').toArray()) as Note[];
				const canvases = (await tx.table('canvases').toArray()) as Canvas[];
				if (notes.length === 0 && canvases.length === 0) return;

				const now = Date.now();
				const legacySession: Session = {
					id: LEGACY_SESSION_ID,
					title: 'My existing MASH desk',
					mode: 'kept',
					status: 'active',
					created: now,
					modified: now,
					lastMeaningfulActivityAt: now
				};
				await tx.table('sessions').put(legacySession);
				for (const note of notes) {
					await tx.table('notes').update(note.id, {
						sessionId: LEGACY_SESSION_ID,
						scope: 'kept',
						keptAt: note.modified || now
					});
				}
				for (const canvas of canvases) {
					await tx.table('canvases').update(canvas.id, { sessionId: LEGACY_SESSION_ID });
				}
			});
		this.version(8).stores({
			notes: 'id, modified, folder, pinned, deletedAt, sessionId, scope, operationId, *tags',
			sessions: 'id, mode, status, modified, lastMeaningfulActivityAt, expiresAt, recoveryUntil',
			canvases: 'id, sessionId, folder, modified, &[sessionId+folder]',
			canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]',
			canvasEdges: 'id, canvasId, fromItemId, toItemId, &[canvasId+fromItemId+toItemId]',
			operations: 'id, sessionId, type, created, revertedAt, *inputNoteIds, *outputNoteIds'
		});
		// Out-of-line image pixels (mash-blob: refs in note bodies).
		this.version(9).stores({
			notes: 'id, modified, folder, pinned, deletedAt, sessionId, scope, operationId, *tags',
			sessions: 'id, mode, status, modified, lastMeaningfulActivityAt, expiresAt, recoveryUntil',
			canvases: 'id, sessionId, folder, modified, &[sessionId+folder]',
			canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]',
			canvasEdges: 'id, canvasId, fromItemId, toItemId, &[canvasId+fromItemId+toItemId]',
			operations: 'id, sessionId, type, created, revertedAt, *inputNoteIds, *outputNoteIds',
			noteBlobs: 'id, created, mime'
		});
		// Non-note canvas marks (arrows in v1; shapes/freehand can extend the union later).
		// Version 11 adds delete markers. The shared index strings stay one copy in the shell.
		const shellStores = {
			notes: 'id, modified, folder, pinned, deletedAt, sessionId, scope, operationId, *tags',
			sessions: 'id, mode, status, modified, lastMeaningfulActivityAt, expiresAt, recoveryUntil',
			canvases: 'id, sessionId, folder, modified, &[sessionId+folder]',
			canvasItems: 'id, canvasId, noteId, &[canvasId+noteId]',
			canvasEdges: 'id, canvasId, fromItemId, toItemId, &[canvasId+fromItemId+toItemId]',
			canvasElements: 'id, canvasId, kind, modified',
			operations: 'id, sessionId, type, created, revertedAt, *inputNoteIds, *outputNoteIds',
			noteBlobs: 'id, created, mime'
		};
		this.version(10).stores({ ...shellStores });
		this.version(11).stores({
			...shellStores,
			deskDeletions: 'id, canvasId'
		});
	}
}

export const db = new MashDB();
export const KEPT_COLLECTION_SESSION_ID = 'mash-kept-takeaways';

// =============================================================================
// UTILITIES
// =============================================================================

export function newId(): string {
	return crypto.randomUUID();
}

function normalizeTitle(title: string | undefined): string {
	return (title?.trim() || 'Untitled').slice(0, 200);
}

// =============================================================================
// NOTES CRUD — DB only. Search index updates are the UI's responsibility.
// =============================================================================

export function clonePlainNote(note: Note): Note {
	return {
		...note,
		tags: [...note.tags],
		...(note.links ? { links: [...note.links] } : {}),
		...(note.mashedFrom ? { mashedFrom: [...note.mashedFrom] } : {}),
		...(note.source ? { source: { ...note.source } } : {})
	};
}

export function clonePlainNotePatch(changes: Partial<Note>): Partial<Note> {
	const patch: Partial<Note> = { ...changes };
	if (changes.tags !== undefined) patch.tags = [...changes.tags];
	if (changes.links !== undefined) patch.links = [...changes.links];
	if (changes.mashedFrom !== undefined) patch.mashedFrom = [...changes.mashedFrom];
	if (changes.source !== undefined) patch.source = { ...changes.source };
	return patch;
}

export function putNote(note: Note): Promise<string> {
	return db.notes.put(clonePlainNote(note));
}

export function putNotes(notes: readonly Note[]): Promise<string> {
	return db.notes.bulkPut(notes.map(clonePlainNote));
}

export function startNoteUpdate(
	id: string,
	changes: Partial<Note>,
	opts?: { touchModified?: boolean }
): Promise<number> {
	const patch = clonePlainNotePatch(changes);
	if (opts?.touchModified !== false) patch.modified = Date.now();
	return db.notes.update(id, patch);
}

/**
 * Creates a new note. Returns the full Note object.
 */
export async function createNote(partial: {
	title?: string;
	body?: string;
	folder?: string;
	tags?: string[];
	links?: string[];
	mashedFrom?: string[];
	operationId?: string;
	pinned?: 0 | 1;
	textAlign?: Note['textAlign'];
	source?: Note['source'];
	sessionId?: string;
	scope?: Note['scope'];
	keptAt?: number;
}): Promise<Note> {
	const note: Note = clonePlainNote({
		id: newId(),
		title: normalizeTitle(partial.title),
		body: partial.body ?? '',
		folder: partial.folder ?? '',
		tags: partial.tags ?? [],
		links: partial.links ?? [],
		mashedFrom: partial.mashedFrom,
		operationId: partial.operationId,
		created: Date.now(),
		modified: Date.now(),
		pinned: partial.pinned === 1 ? 1 : 0,
		textAlign: partial.textAlign,
		source: partial.source,
		sessionId: partial.sessionId,
		scope: partial.scope,
		keptAt: partial.keptAt
	});

	await db.notes.add(note);
	return note;
}

/**
 * Retrieves active (non-deleted) notes, sorted by pinned (desc) then modified (desc).
 */
export async function getActiveNotes(opts?: {
	limit?: number;
	sessionId?: string;
	keptCollection?: boolean;
	/** When loading a session desk, also include kept-scope pantry notes. */
	includeKeptPantry?: boolean;
}): Promise<Note[]> {
	let notes = opts?.keptCollection
		? await db.notes.where('scope').equals('kept').toArray()
		: opts?.sessionId
			? await db.notes.where('sessionId').equals(opts.sessionId).toArray()
			: await db.notes.orderBy('modified').reverse().toArray();

	if (opts?.includeKeptPantry && opts.sessionId && !opts.keptCollection) {
		const pantry = await db.notes.where('scope').equals('kept').toArray();
		const byId = new Map<string, Note>();
		for (const note of pantry) {
			if (note.deletedAt == null) byId.set(note.id, note);
		}
		for (const note of notes) {
			if (note.deletedAt == null) byId.set(note.id, note);
		}
		notes = [...byId.values()];
	}

	notes = notes.filter((n) => n.deletedAt == null);
	notes.sort((a, b) => {
		const aSystem = a.system === 'mash-team-welcome';
		const bSystem = b.system === 'mash-team-welcome';
		if (aSystem !== bSystem) return aSystem ? -1 : 1;
		const aKept = a.scope === 'kept' ? 1 : 0;
		const bKept = b.scope === 'kept' ? 1 : 0;
		if (aKept !== bKept) return aKept - bKept;
		if (a.pinned !== b.pinned) return b.pinned - a.pinned;
		return b.modified - a.modified;
	});
	if (opts?.limit) notes = notes.slice(0, opts.limit);

	return notes;
}

// =============================================================================
// SESSION LIFECYCLE
// =============================================================================

export async function createSessionRecord(input: {
	title?: string;
	mode: SessionMode;
	now?: number;
	expiresAt?: number;
}): Promise<Session> {
	const now = input.now ?? Date.now();
	const session: Session = {
		id: newId(),
		title: input.title?.trim() || (input.mode === 'scratch' ? 'Scratch desk' : 'Kept desk'),
		mode: input.mode,
		status: 'active',
		created: now,
		modified: now,
		lastMeaningfulActivityAt: now,
		expiresAt: input.mode === 'scratch' ? input.expiresAt : undefined
	};
	await db.sessions.add(session);
	return session;
}

export async function listSessionRecords(): Promise<Session[]> {
	const sessions = await db.sessions.toArray();
	return sessions.sort((a, b) => b.modified - a.modified);
}

export async function updateSessionRecord(id: string, patch: Partial<Session>): Promise<Session> {
	await db.sessions.update(id, patch);
	const session = await db.sessions.get(id);
	if (!session) throw new Error(`Session not found after update: ${id}`);
	return session;
}

function keptCollectionSession(now: number): Session {
	return {
		id: KEPT_COLLECTION_SESSION_ID,
		title: 'Kept takeaways',
		mode: 'kept',
		status: 'active',
		created: now,
		modified: now,
		lastMeaningfulActivityAt: now
	};
}

export async function promoteNotesToKept(
	sessionId: string,
	noteIds: string[],
	now = Date.now()
): Promise<Note[]> {
	const requested = new Set(noteIds);
	if (requested.size === 0) return [];
	return db.transaction('rw', db.sessions, db.notes, async () => {
		const candidates = await db.notes.where('sessionId').equals(sessionId).toArray();
		const promoted = candidates
			.filter((note) => requested.has(note.id) && note.deletedAt == null)
			.map((note) => ({ ...note, scope: 'kept' as const, keptAt: note.keptAt ?? now }));
		if (promoted.length === 0) return [];
		const existingCollection = await db.sessions.get(KEPT_COLLECTION_SESSION_ID);
		if (!existingCollection) await db.sessions.add(keptCollectionSession(now));
		else await db.sessions.update(KEPT_COLLECTION_SESSION_ID, { modified: now });
		await db.notes.bulkPut(promoted);
		return promoted;
	});
}

export async function deleteSessionPermanently(
	id: string,
	opts?: { preserveKeptNotes?: boolean }
): Promise<void> {
	await db.transaction(
		'rw',
		[
			db.sessions,
			db.notes,
			db.canvases,
			db.canvasItems,
			db.canvasEdges,
			db.canvasElements,
			db.operations,
			db.deskDeletions
		],
		async () => {
			const canvases = await db.canvases.where('sessionId').equals(id).toArray();
			const canvasIds = canvases.map((canvas) => canvas.id);
			for (const canvasId of canvasIds) {
				await clearCanvasChildren(canvasId);
			}
			if (canvasIds.length > 0) await db.canvases.bulkDelete(canvasIds);
			const notes = await db.notes.where('sessionId').equals(id).toArray();
			const keptNotes = opts?.preserveKeptNotes
				? notes.filter((note) => note.scope === 'kept' && note.deletedAt == null)
				: [];
			const keptIds = new Set(keptNotes.map((note) => note.id));
			const keptOperationIds = new Set(
				keptNotes
					.map((note) => note.operationId)
					.filter((operationId): operationId is string => Boolean(operationId))
			);
			if (keptNotes.length > 0) {
				const collection = await db.sessions.get(KEPT_COLLECTION_SESSION_ID);
				if (!collection) await db.sessions.add(keptCollectionSession(Date.now()));
				await db.notes.bulkPut(
					keptNotes.map((note) => ({ ...note, sessionId: KEPT_COLLECTION_SESSION_ID }))
				);
			}
			const deleteNoteIds = notes.filter((note) => !keptIds.has(note.id)).map((note) => note.id);
			if (deleteNoteIds.length > 0) await db.notes.bulkDelete(deleteNoteIds);
			const operations = await db.operations.where('sessionId').equals(id).toArray();
			for (const operation of operations) {
				if (keptOperationIds.has(operation.id)) {
					await db.operations.update(operation.id, { sessionId: KEPT_COLLECTION_SESSION_ID });
				} else {
					await db.operations.delete(operation.id);
				}
			}
			await db.sessions.delete(id);
		}
	);
	// Hard-deleted notes leave unreferenced mash-blob rows; sweep outside the
	// main transaction so noteBlobs is not required on every session path.
	try {
		const { gcOrphanNoteBlobs } = await import('./note-blobs');
		await gcOrphanNoteBlobs();
	} catch (e) {
		console.error('Blob GC after session delete failed', e);
	}
}

export async function createOperationRecord(
	input: Omit<Operation, 'id' | 'created' | 'revertedAt'>
): Promise<Operation> {
	const operation: Operation = { ...input, id: newId(), created: Date.now() };
	await db.operations.add(operation);
	return operation;
}

export async function setOperationReverted(id: string, reverted: boolean): Promise<void> {
	await db.operations.update(id, { revertedAt: reverted ? Date.now() : undefined });
}

export async function listOperationRecords(sessionId: string): Promise<Operation[]> {
	const operations = await db.operations.where('sessionId').equals(sessionId).toArray();
	return operations.sort((a, b) => b.created - a.created);
}

/** Hard-replace generated note records during an in-session operation undo/redo. */
export async function replaceNoteSubset(
	affectedIds: string[],
	desiredNotes: Note[]
): Promise<void> {
	await db.transaction('rw', db.notes, async () => {
		if (affectedIds.length > 0) await db.notes.bulkDelete(affectedIds);
		if (desiredNotes.length > 0) {
			await db.notes.bulkPut(desiredNotes.map(clonePlainNote));
		}
	});
}

/**
 * Updates a note by ID. Returns the full updated Note.
 */
export async function updateNote(id: string, changes: Partial<Note>): Promise<Note> {
	const existing = await db.notes.get(id);
	if (existing?.system === 'mash-team-welcome') return existing;
	await startNoteUpdate(id, changes);
	const updated = await db.notes.get(id);
	if (!updated) throw new Error(`Note not found after update: ${id}`);
	return updated;
}

/**
 * Soft-deletes a note by ID. Sets deletedAt, strips canvas placements.
 * DB only — caller should also removeNoteFromSearch.
 */
export async function deleteNote(id: string): Promise<void> {
	const existing = await db.notes.get(id);
	if (!existing) return;
	if (existing.system === 'mash-team-welcome') return;
	const deletedAt = Date.now();
	await db.notes.put({ ...existing, deletedAt, modified: Math.max(existing.modified, deletedAt) });
	// Drop canvas placements + incident flow edges for this note
	const items = await db.canvasItems.where('noteId').equals(id).toArray();
	for (const item of items) {
		await removeEdgesForItem(item.id);
		await removeCanvasElementsForItem(item.id);
		await rememberItem(item.canvasId, item.noteId, deletedAt);
	}
	await db.canvasItems.where('noteId').equals(id).delete();
	// Orphan mash-blob: rows only if no remaining note references them.
	if (existing.body.includes('mash-blob:')) {
		const { gcBlobsAfterNoteDelete } = await import('./note-blobs');
		await gcBlobsAfterNoteDelete(existing.body);
	}
}

/**
 * Fire-and-forget DB write. Used for optimistic UI updates where the
 * full Note is already known. Does NOT touch search — caller does that.
 */
export function syncNoteUpdate(id: string, partial: Partial<Note>): void {
	void syncNoteUpdateAsync(id, partial).catch((e) =>
		console.error('Mash syncNoteUpdate DB write failed:', e)
	);
}

/** Awaitable sticky persist — used when flushing before sync import. */
export async function syncNoteUpdateAsync(id: string, partial: Partial<Note>): Promise<void> {
	const existing = await db.notes.get(id);
	if (existing?.system === 'mash-team-welcome') return;
	await startNoteUpdate(id, partial);
}

/**
 * Returns active notes for search index hydration on startup.
 */
export async function getAllNotesForSearchIndex(): Promise<Note[]> {
	const notes = await db.notes.toArray();
	return notes.filter((n) => n.deletedAt == null);
}

// =============================================================================
// CANVAS CRUD
// =============================================================================

/**
 * Get or create the default canvas for a folder path.
 * Unique on `folder` — concurrent callers share one canvas.
 * Pass `PINNED_CANVAS_KEY` for the dedicated Pinned desk.
 */
export async function getOrCreateFolderCanvas(folder: string, sessionId?: string): Promise<Canvas> {
	return db.transaction('rw', db.canvases, async () => {
		const existing = sessionId
			? await db.canvases.where('[sessionId+folder]').equals([sessionId, folder]).first()
			: await db.canvases.where('folder').equals(folder).first();
		if (existing) return existing;

		const now = Date.now();
		const title =
			folder === '__mash_pinned__' ? 'Pinned canvas' : folder ? `${folder} canvas` : 'Root canvas';
		const canvas: Canvas = {
			id: newId(),
			folder,
			title,
			created: now,
			modified: now,
			sessionId
		};
		try {
			await db.canvases.add(canvas);
			return canvas;
		} catch {
			const raced = sessionId
				? await db.canvases.where('[sessionId+folder]').equals([sessionId, folder]).first()
				: await db.canvases.where('folder').equals(folder).first();
			if (raced) return raced;
			throw new Error('Failed to create folder canvas');
		}
	});
}

export async function clearCanvasChildren(canvasId: string): Promise<void> {
	await db.canvasEdges.where('canvasId').equals(canvasId).delete();
	await db.canvasElements.where('canvasId').equals(canvasId).delete();
	await db.canvasItems.where('canvasId').equals(canvasId).delete();
	await db.deskDeletions.where('canvasId').equals(canvasId).delete();
}

export async function deleteCanvasPermanently(canvasId: string): Promise<void> {
	await db.transaction(
		'rw',
		[db.canvases, db.canvasItems, db.canvasEdges, db.canvasElements, db.deskDeletions],
		async () => {
			await clearCanvasChildren(canvasId);
			await db.canvases.delete(canvasId);
		}
	);
}

export async function getCanvasItems(canvasId: string): Promise<CanvasItem[]> {
	return db.canvasItems.where('canvasId').equals(canvasId).toArray();
}

export async function updateCanvasBowls(canvasId: string, bowls: CanvasBowl[]): Promise<void> {
	await db.canvases.update(canvasId, {
		bowls: bowls.map((bowl) => ({ ...bowl, itemIds: [...bowl.itemIds] })),
		modified: Date.now()
	});
}

export async function addNoteToCanvas(
	canvasId: string,
	noteId: string,
	pos?: { x: number; y: number; w?: number; h?: number }
): Promise<CanvasItem> {
	return db.transaction('rw', db.canvasItems, db.canvases, async () => {
		const existing = await db.canvasItems
			.where('[canvasId+noteId]')
			.equals([canvasId, noteId])
			.first();
		if (existing) return existing;

		const count = await db.canvasItems.where('canvasId').equals(canvasId).count();
		const slot = gridSlotPosition(count);
		const now = Date.now();
		const item: CanvasItem = {
			id: newId(),
			canvasId,
			noteId,
			x: pos?.x ?? slot.x,
			y: pos?.y ?? slot.y,
			w: pos?.w ?? 220,
			h: pos?.h ?? 120,
			modified: now
		};
		try {
			await db.canvasItems.add(item);
			await db.canvases.update(canvasId, { modified: now });
			return item;
		} catch {
			const raced = await db.canvasItems
				.where('[canvasId+noteId]')
				.equals([canvasId, noteId])
				.first();
			if (raced) return raced;
			throw new Error('Failed to add note to canvas');
		}
	});
}

export async function updateCanvasItemPosition(
	id: string,
	pos: { x: number; y: number; w?: number; h?: number },
	opts?: { touchCanvas?: boolean }
): Promise<void> {
	const item = await db.canvasItems.get(id);
	const now = Date.now();
	const patch: Partial<CanvasItem> = { x: pos.x, y: pos.y, modified: now };
	if (pos.w !== undefined) patch.w = pos.w;
	if (pos.h !== undefined) patch.h = pos.h;
	await db.canvasItems.update(id, patch);
	if (item && opts?.touchCanvas !== false) {
		await db.canvases.update(item.canvasId, { modified: now });
	}
}

export async function updateCanvasItemColor(id: string, color: CanvasItem['color']): Promise<void> {
	const item = await db.canvasItems.get(id);
	if (!item) return;
	const now = Date.now();
	const next = { ...item, modified: now };
	if (color) next.color = color;
	else delete next.color;
	await db.transaction('rw', db.canvasItems, db.canvases, async () => {
		await db.canvasItems.put(next);
		await db.canvases.update(item.canvasId, { modified: now });
	});
}

/** Apply one placement color to several cards without thrashing IndexedDB. */
export async function bulkUpdateCanvasItemColors(
	itemIds: string[],
	color: CanvasItem['color']
): Promise<void> {
	const ids = [...new Set(itemIds)];
	if (ids.length === 0) return;
	const now = Date.now();
	await db.transaction('rw', db.canvasItems, db.canvases, async () => {
		const items = await db.canvasItems.bulkGet(ids);
		let canvasId: string | undefined;
		for (const item of items) {
			if (!item) continue;
			canvasId ??= item.canvasId;
			const next = { ...item, modified: now };
			if (color) next.color = color;
			else delete next.color;
			await db.canvasItems.put(next);
		}
		if (canvasId) await db.canvases.update(canvasId, { modified: now });
	});
}

/**
 * Batch layout writes in one transaction; touch parent canvas once.
 * Prefer this for multi-card arrange / drag-end.
 */
export async function bulkUpdateCanvasItemPositions(
	moves: Array<{ itemId: string; x: number; y: number; w?: number; h?: number }>
): Promise<void> {
	if (moves.length === 0) return;
	if (moves.length === 1) {
		const m = moves[0]!;
		await updateCanvasItemPosition(m.itemId, { x: m.x, y: m.y, w: m.w, h: m.h });
		return;
	}
	const now = Date.now();
	await db.transaction('rw', db.canvasItems, db.canvases, async () => {
		let canvasId: string | undefined;
		for (const m of moves) {
			const patch: Partial<CanvasItem> = { x: m.x, y: m.y, modified: now };
			if (m.w !== undefined) patch.w = m.w;
			if (m.h !== undefined) patch.h = m.h;
			if (!canvasId) {
				const item = await db.canvasItems.get(m.itemId);
				canvasId = item?.canvasId;
			}
			await db.canvasItems.update(m.itemId, patch);
		}
		if (canvasId) {
			await db.canvases.update(canvasId, { modified: now });
		}
	});
}

export async function removeCanvasItem(id: string): Promise<void> {
	const item = await db.canvasItems.get(id);
	await removeEdgesForItem(id);
	await removeCanvasElementsForItem(id);
	await db.canvasItems.delete(id);
	if (item) {
		await rememberItem(item.canvasId, item.noteId);
		await db.canvases.update(item.canvasId, { modified: Date.now() });
	}
}

/**
 * Replace a known subset of canvas cards while preserving their stable ids (operator undo/redo).
 * Returns the written cards. Each `modified` is the time of this write.
 */
export async function replaceCanvasItemSubset(
	canvasId: string,
	affectedIds: string[],
	desiredItems: CanvasItem[]
): Promise<StampedCanvasItem[]> {
	const desiredIds = new Set(desiredItems.map((item) => item.id));
	const removedIds = affectedIds.filter((id) => !desiredIds.has(id));
	const removedItems = removedIds.length > 0 ? await db.canvasItems.bulkGet(removedIds) : [];
	if (removedIds.length > 0) {
		const removedIdSet = new Set(removedIds);
		const elements = await db.canvasElements.where('canvasId').equals(canvasId).toArray();
		for (const element of elements) {
			if ([...removedIdSet].some((itemId) => canvasElementBindsItem(element, itemId))) {
				await rememberElementDeletion(element);
			}
		}
	}
	for (const item of removedItems) {
		if (item) await rememberItem(item.canvasId, item.noteId);
	}
	const restoredItems: StampedCanvasItem[] = [];
	const now = Date.now();
	let restoredAt = now;
	for (const item of desiredItems) {
		const deletedAt = await forgetItem(item.canvasId, item.noteId);
		const modified = deletedAt == null ? now : restoredEditTime(deletedAt, now);
		restoredAt = Math.max(restoredAt, modified);
		restoredItems.push({ ...item, modified });
	}
	await db.transaction('rw', db.canvasItems, db.canvasElements, db.canvases, async () => {
		if (affectedIds.length > 0) await db.canvasItems.bulkDelete(affectedIds);
		if (restoredItems.length > 0) await db.canvasItems.bulkPut(restoredItems);
		const gone = new Set(removedIds);
		if (gone.size > 0) {
			const elements = await db.canvasElements.where('canvasId').equals(canvasId).toArray();
			const orphanIds = elements
				.filter((element) => [...gone].some((itemId) => canvasElementBindsItem(element, itemId)))
				.map((element) => element.id);
			if (orphanIds.length > 0) await db.canvasElements.bulkDelete(orphanIds);
		}
		await db.canvases.update(canvasId, { modified: restoredAt });
	});
	return restoredItems;
}

export async function removeNotesFromCanvas(canvasId: string, noteIds: string[]): Promise<void> {
	if (noteIds.length === 0) return;
	const idSet = new Set(noteIds);
	const items = await db.canvasItems.where('canvasId').equals(canvasId).toArray();
	const toDelete = items.filter((i) => idSet.has(i.noteId));
	for (const item of toDelete) {
		await removeEdgesForItem(item.id);
		await removeCanvasElementsForItem(item.id);
		await rememberItem(item.canvasId, item.noteId);
	}
	await db.canvasItems.bulkDelete(toDelete.map((item) => item.id));
	if (toDelete.length > 0) {
		await db.canvases.update(canvasId, { modified: Date.now() });
	}
}

// =============================================================================
// CANVAS FLOW EDGES
// =============================================================================

export async function listCanvasEdges(canvasId: string): Promise<CanvasEdge[]> {
	return db.canvasEdges.where('canvasId').equals(canvasId).toArray();
}

export async function addCanvasEdge(
	canvasId: string,
	fromItemId: string,
	toItemId: string
): Promise<CanvasEdge> {
	if (fromItemId === toItemId) {
		throw new Error('Cannot link a card to itself');
	}
	return db.transaction('rw', db.canvasEdges, db.canvases, async () => {
		const existing = await db.canvasEdges
			.where('[canvasId+fromItemId+toItemId]')
			.equals([canvasId, fromItemId, toItemId])
			.first();
		if (existing) return existing;

		const edge: CanvasEdge = {
			id: newId(),
			canvasId,
			fromItemId,
			toItemId,
			created: Date.now()
		};
		try {
			await db.canvasEdges.add(edge);
			await db.canvases.update(canvasId, { modified: Date.now() });
			return edge;
		} catch {
			const raced = await db.canvasEdges
				.where('[canvasId+fromItemId+toItemId]')
				.equals([canvasId, fromItemId, toItemId])
				.first();
			if (raced) return raced;
			throw new Error('Failed to add canvas edge');
		}
	});
}

export async function removeCanvasEdge(id: string): Promise<void> {
	const edge = await db.canvasEdges.get(id);
	await db.canvasEdges.delete(id);
	if (edge) {
		await rememberEdgeDeletion(edge);
		await db.canvases.update(edge.canvasId, { modified: Date.now() });
	}
}

/**
 * Replace all edges on a canvas (used by undo/redo of link actions).
 * Returns the persisted edges with any bumped `created` timestamps.
 */
export async function replaceCanvasEdges(
	canvasId: string,
	edges: CanvasEdge[]
): Promise<CanvasEdge[]> {
	const nextIds = new Set(
		edges.filter((edge) => edge.canvasId === canvasId).map((edge) => edge.id)
	);
	const existing = await db.canvasEdges.where('canvasId').equals(canvasId).toArray();
	for (const edge of existing) {
		if (!nextIds.has(edge.id)) await rememberEdgeDeletion(edge);
	}
	const next: CanvasEdge[] = [];
	let restoredAt = Date.now();
	for (const edge of edges) {
		if (edge.canvasId !== canvasId) continue;
		const deletedAt = await forgetEdgeDeletion(edge);
		if (deletedAt != null && edge.created <= deletedAt) {
			const created = restoredEditTime(deletedAt);
			restoredAt = Math.max(restoredAt, created);
			next.push({ ...edge, created });
		} else {
			next.push(edge);
		}
	}
	await db.transaction('rw', db.canvasEdges, db.canvases, async () => {
		if (existing.length > 0) await db.canvasEdges.bulkDelete(existing.map((edge) => edge.id));
		if (next.length > 0) await db.canvasEdges.bulkAdd(next);
		await db.canvases.update(canvasId, { modified: restoredAt });
	});
	return next;
}

/** Delete all flow edges that touch a canvas item (as source or target). */
export async function removeEdgesForItem(itemId: string): Promise<void> {
	const from = await db.canvasEdges.where('fromItemId').equals(itemId).toArray();
	const to = await db.canvasEdges.where('toItemId').equals(itemId).toArray();
	const edges = [...new Map([...from, ...to].map((edge) => [edge.id, edge])).values()];
	if (edges.length === 0) return;
	for (const edge of edges) await rememberEdgeDeletion(edge);
	const canvasId = edges[0]?.canvasId;
	await db.canvasEdges.bulkDelete(edges.map((edge) => edge.id));
	if (canvasId) {
		await db.canvases.update(canvasId, { modified: Date.now() });
	}
}

// =============================================================================
// CANVAS ELEMENTS — cosmetic relationships and future annotations
// =============================================================================

export async function listCanvasElements(canvasId: string): Promise<CanvasElement[]> {
	const rows = await db.canvasElements.where('canvasId').equals(canvasId).toArray();
	return rows.map(cloneCanvasElement);
}

async function assertCanvasElementReferences(element: CanvasElement): Promise<void> {
	if (!(await db.canvases.get(element.canvasId))) {
		throw new Error('Canvas element references a missing canvas');
	}
	const itemIds = canvasElementItemIds(element);
	if (itemIds.length === 0) return;
	const items = await db.canvasItems.bulkGet(itemIds);
	if (items.some((item) => !item || item.canvasId !== element.canvasId)) {
		throw new Error('Canvas element contains a broken card binding');
	}
}

export async function addCanvasElement(element: CanvasElement): Promise<CanvasElement> {
	const row = cloneCanvasElement(element);
	await db.transaction('rw', db.canvasElements, db.canvases, db.canvasItems, async () => {
		await assertCanvasElementReferences(row);
		await db.canvasElements.add(row);
		await db.canvases.update(row.canvasId, { modified: Date.now() });
	});
	return cloneCanvasElement(row);
}

export async function updateCanvasElement(
	id: string,
	patch: Partial<Omit<CanvasElement, 'id' | 'canvasId' | 'kind' | 'version' | 'created'>>
): Promise<CanvasElement | null> {
	const existing = await db.canvasElements.get(id);
	if (!existing) return null;
	const next = cloneCanvasElement({
		...existing,
		...patch,
		modified: Date.now()
	} as CanvasElement);
	await db.transaction('rw', db.canvasElements, db.canvases, db.canvasItems, async () => {
		await assertCanvasElementReferences(next);
		await db.canvasElements.put(next);
		await db.canvases.update(next.canvasId, { modified: next.modified });
	});
	return cloneCanvasElement(next);
}

export async function removeCanvasElement(id: string): Promise<void> {
	const element = await db.canvasElements.get(id);
	if (!element) return;
	await db.transaction('rw', db.canvasElements, db.canvases, async () => {
		await db.canvasElements.delete(id);
		await db.canvases.update(element.canvasId, { modified: Date.now() });
	});
	await rememberElementDeletion(element);
}

/**
 * Replace every cosmetic element on one canvas (used by restore and undo/redo).
 * Returns the persisted elements with any bumped `modified` timestamps.
 */
export async function replaceCanvasElements(
	canvasId: string,
	elements: CanvasElement[]
): Promise<CanvasElement[]> {
	const nextIds = new Set(
		elements.filter((element) => element.canvasId === canvasId).map((element) => element.id)
	);
	const existing = await db.canvasElements.where('canvasId').equals(canvasId).toArray();
	for (const element of existing) {
		if (!nextIds.has(element.id)) await rememberElementDeletion(element);
	}
	const next: CanvasElement[] = [];
	let restoredAt = Date.now();
	for (const element of elements) {
		if (element.canvasId !== canvasId) continue;
		const deletedAt = await forgetElementDeletion(element);
		const row = cloneCanvasElement(element);
		if (deletedAt != null && row.modified <= deletedAt) {
			row.modified = restoredEditTime(deletedAt);
			restoredAt = Math.max(restoredAt, row.modified);
		}
		next.push(row);
	}
	await db.transaction('rw', db.canvasElements, db.canvases, db.canvasItems, async () => {
		await db.canvasElements.where('canvasId').equals(canvasId).delete();
		for (const element of next) await assertCanvasElementReferences(element);
		if (next.length > 0) await db.canvasElements.bulkAdd(next);
		await db.canvases.update(canvasId, { modified: restoredAt });
	});
	return next;
}

/** Delete cosmetic arrows that bind to a removed card. */
export async function removeCanvasElementsForItem(itemId: string): Promise<void> {
	const elements = await db.canvasElements.toArray();
	const bound = elements.filter((element) => canvasElementBindsItem(element, itemId));
	if (bound.length === 0) return;
	for (const element of bound) await rememberElementDeletion(element);
	await db.canvasElements.bulkDelete(bound.map((element) => element.id));
	for (const canvasId of new Set(bound.map((element) => element.canvasId))) {
		await db.canvases.update(canvasId, { modified: Date.now() });
	}
}
