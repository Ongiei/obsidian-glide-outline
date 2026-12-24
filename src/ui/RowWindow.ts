/** Prefix sums of measured deviations from the single-line row estimate.
 * Both a height correction and a lookup cost O(log n), including deep jumps. */
export class RowWindow {
	private readonly tree: Float64Array;
	private readonly measured = new Map<number, number>();
	start = 0;
	end = 0;

	constructor(readonly count: number, readonly estimate: number) {
		this.tree = new Float64Array(count + 1);
	}

	height(index: number): number {
		return this.measured.get(index) ?? this.estimate;
	}

	measure(index: number, height: number): void {
		const delta = height - this.height(index);
		if (!delta || index < 0 || index >= this.count) return;
		this.measured.set(index, height);
		for (let i = index + 1; i <= this.count; i += i & -i) this.tree[i] += delta;
	}

	top(index: number): number {
		let total = index * this.estimate;
		for (let i = index; i > 0; i -= i & -i) total += this.tree[i];
		return total;
	}

	indexAt(y: number): number {
		let index = 0;
		for (let step = 2 ** Math.floor(Math.log2(this.count)); step >= 1; step /= 2) {
			const next = index + step;
			if (next > this.count) continue;
			const span = step * this.estimate + this.tree[next];
			if (span <= y) {
				index = next;
				y -= span;
			}
		}
		return Math.min(index, this.count - 1);
	}

	/** Refill in blocks to avoid DOM churn on every one-row scroll. */
	move(scroll: number, height: number): boolean {
		const first = this.indexAt(scroll);
		const last = this.indexAt(scroll + height);
		if ((this.start === 0 || first >= this.start + 4) &&
			(this.end === this.count || last < this.end - 4)) return false;
		this.start = Math.max(0, first - 10);
		this.end = Math.min(this.count, last + 11);
		return true;
	}
}
