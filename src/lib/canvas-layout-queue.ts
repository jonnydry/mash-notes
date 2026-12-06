import { bulkUpdateCanvasItemPositions, updateCanvasItemPosition } from './db';

/** Serializes canvas position/size writes so later moves cannot pass an in-flight bump or restore. */
export function createCanvasLayoutQueue() {
	let pending: Promise<unknown> = Promise.resolve();

	function enqueue(write: () => Promise<void>): Promise<void> {
		const run = pending.then(write, write);
		pending = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	}

	return {
		updatePosition(
			id: string,
			pos: { x: number; y: number; w?: number; h?: number },
			opts?: { touchCanvas?: boolean }
		): Promise<void> {
			return enqueue(() => updateCanvasItemPosition(id, pos, opts));
		},
		bulkUpdatePositions(
			moves: Array<{ itemId: string; x: number; y: number; w?: number; h?: number }>
		): Promise<void> {
			return enqueue(() => bulkUpdateCanvasItemPositions(moves));
		}
	};
}
