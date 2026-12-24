// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { RowWindow } from "../src/ui/RowWindow";
import { GlideOutlineView } from "../src/ui/GlideOutlineView";
import { DEFAULT_SETTINGS } from "../src/settings";

const items = Array.from({ length: 3000 }, (_, line) => ({
	key: String(line), level: 2, line, text: "Heading " + line, displaySource: "**Heading " + line + "**",
}));

describe("windowed outline", () => {
	it("inverts variable prefix heights including replacements and exact boundaries", () => {
		const rows = new RowWindow(3000, 24);
		const heights = items.map((_, i) => i % 7 ? 24 : 36);
		heights.forEach((h, i) => rows.measure(i, h));
		rows.measure(9, 80);
		rows.measure(9, heights[9]);
		let y = 0;
		for (let i = 0; i < heights.length; i++) {
			expect(rows.top(i)).toBe(y);
			expect(rows.indexAt(y)).toBe(i);
			y += heights[i];
			expect(rows.indexAt(y - 0.25)).toBe(i);
		}
		expect(rows.top(3000)).toBe(y);
		expect(rows.indexAt(y + 999)).toBe(2999);
	});

	it("bounds rich rendering, retains focus and restores the active item at the far end", () => {
		const host = document.createElement("div"); document.body.append(host);
		const cleanup = vi.fn();
		const renderLabel = vi.fn(() => cleanup);
		const settings = { ...DEFAULT_SETTINGS, renderMarkdown: true };
		const view = new GlideOutlineView(host, () => settings, { onJump: vi.fn(), renderLabel });
		const vp = view.viewportEl;
		Object.defineProperty(vp, "clientHeight", { value: 700 });
		const scroll = (y: number) => {
			vp.scrollTop = y;
			vp.dispatchEvent(new Event("scroll"));
		};
		try {
			view.setItems(items);
			expect(view.getItems()).toHaveLength(3000);
			expect(renderLabel.mock.calls.length).toBeLessThan(60);
			const first = view.getItemRecord("0")!.buttonEl;
			first.focus();
			view.setInteractionState("pressed");
			scroll(99999);
			expect(view.getItemRecord("2999")).toBeUndefined();
			view.setInteractionState("expanded-keyboard");
			view.setActiveKey("2999");
			expect(view.getItemRecord("2999")?.buttonEl.getAttribute("aria-current")).toBe("true");
			expect(document.activeElement).toBe(first);
			expect(cleanup).toHaveBeenCalled();
			expect(view.collectEnvelope().items.at(-1)?.key).toBe("2999");
			expect(view.listEl.childElementCount).toBeLessThan(65);
			scroll(0);
			expect(document.activeElement).toBe(first);
			expect(view.getItemRecord("2999")).toBeUndefined();
			expect(view.listEl.querySelector(".glide-outline-pinned")).toBeNull();
			view.setItems(items.slice(0, 3));
			expect(view.listEl.children).toHaveLength(3);
			expect(view.listEl.classList.contains("glide-outline-window")).toBe(false);
		} finally {
			view.dispose();
			host.remove();
		}
		expect(cleanup.mock.calls.length).toBe(renderLabel.mock.calls.length);
	});

	it("uses fresh jump positions without rewriting rows or remeasuring for a line-only edit", () => {
		const host = document.createElement("div"); document.body.append(host);
		const jump = vi.fn();
		const view = new GlideOutlineView(host, () => DEFAULT_SETTINGS, { onJump: jump });
		try {
			view.setItems(items);
			const observer = new MutationObserver(() => {});
			observer.observe(view.listEl, { attributes: true, subtree: true, childList: true });
			view.setItems(items.map(item => ({ ...item, line: item.line + 42 })));
			expect(observer.takeRecords()).toHaveLength(0);
			observer.disconnect();
			view.getItemRecord("1")!.buttonEl.click();
			expect(jump).toHaveBeenCalledWith(expect.objectContaining({ line: 43 }));
		} finally {
			view.dispose();
			host.remove();
		}
	});
});
