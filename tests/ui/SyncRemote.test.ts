import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import SyncRemote from "../../src/SyncRemote.svelte";
import { getAllowedActions, type SyncItem } from "../../src/SyncPlanner.ts";

function row(filename: string, operation: "Conflict" | "Updated", action: "None" | "Fetch"): SyncItem {
    return {
        filename, operation, action, defaultAction: action,
        allowedActions: getAllowedActions(operation), zipName: "previous.zip", modified: "",
    };
}

describe("Selective sync conflict copies", () => {
    it("can keep both on existing conflicts and on a manually selected difference", async () => {
        const onApply = vi.fn(() => Promise.resolve());
        render(SyncRemote, {
            initialItems: [row("conflict.md", "Conflict", "None"), row("updated.md", "Updated", "Fetch")],
            onApply,
            onCancel: vi.fn(),
        });
        await fireEvent.click(screen.getByRole("button", { name: "Sync and Keep Both" }));
        const conflict = screen.getByText("conflict.md").closest("tr");
        const updated = screen.getByText("updated.md").closest("tr");
        if (!conflict || !updated) {
            throw new Error("Missing sync table rows");
        }
        expect((within(conflict).getByRole("radio", { name: "Keep Both" }) as HTMLInputElement).checked).toBe(true);
        expect((within(updated).getByRole("radio", { name: "Fetch" }) as HTMLInputElement).checked).toBe(true);
        await fireEvent.click(within(updated).getByRole("radio", { name: "Keep Both" }));
        await fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        expect(onApply).toHaveBeenCalledWith([
            expect.objectContaining({ filename: "conflict.md", action: "Keep Both" }),
            expect.objectContaining({ filename: "updated.md", action: "Keep Both" }),
        ]);
    });
});
