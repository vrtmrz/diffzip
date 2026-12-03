import type { ConfirmActionOptions, UiInteractions } from "@vrtmrz/obsidian-plugin-kit/ui";
import type { App } from "obsidian";
import type { PreservingSyncRemoteDeletion } from "./PreservingSync.ts";
import type { StorageAccessor } from "./StorageAccessor/StorageAccessor.ts";
import { applyRemoteSyncDeletions, confirmRemoteDeletions, createSyncDeletionReview } from "./SyncRemoteDeletions.ts";
import { computeDigest } from "./util.ts";

const text = (value: string) => new TextEncoder().encode(value);

function assertEquals<T>(actual: T, expected: T) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
    }
}

function vaultFixture(entries: Record<string, string>) {
    const files = new Map(Object.entries(entries).map(([path, content]) => [path, { path, data: text(content) }]));
    const trashed: string[] = [];
    const replaceBeforeTrash = new Set<string>();
    const trashFails = new Set<string>();
    const trashReturnsFalse = new Set<string>();
    const trashDoesNothing = new Set<string>();
    const scope = new Set(Object.keys(entries));

    const storage = {
        normalizePath: (path: string) => path,
        stat: (path: string) => Promise.resolve(files.has(path) ? { mtime: 1, type: "file" } : false),
        readBinary: (path: string) => Promise.resolve(files.get(path)!.data.buffer),
    } as unknown as StorageAccessor;
    const app = {
        vault: {
            getFileByPath: (path: string) => files.get(path) ?? null,
            adapter: {
                stat: (path: string) => {
                    const file = files.get(path);
                    if (file && replaceBeforeTrash.has(path)) {
                        files.set(path, { ...file, data: text("concurrent replacement") });
                    }
                    return Promise.resolve(file ? { type: "file", mtime: 1, size: file.data.byteLength } : null);
                },
            },
        },
        fileManager: {
            trashFile: (file: { path: string }) => {
                if (trashFails.has(file.path)) {
                    return Promise.reject(new Error("Trash unavailable."));
                }
                if (trashReturnsFalse.has(file.path)) {
                    return Promise.resolve(false);
                }
                if (trashDoesNothing.has(file.path)) {
                    return Promise.resolve();
                }
                trashed.push(file.path);
                files.delete(file.path);
                return Promise.resolve();
            },
        },
    } as unknown as App;

    return { app, storage, files, trashed, replaceBeforeTrash, trashFails, trashReturnsFalse, trashDoesNothing, scope };
}

async function deletion(path: string): Promise<PreservingSyncRemoteDeletion> {
    return { path, reason: "remote-deletion", expectedLocalDigest: await computeDigest(text("original")) };
}

Deno.test("remote deletions sort both the review and confirmation candidates by filename", async () => {
    const candidates = await Promise.all(["z/alpha.md", "a/bravo.md", "z/same.md", "a/same.md"].map(deletion));
    let confirmed: readonly string[] = [];
    const review = createSyncDeletionReview([...candidates, { path: "other.md", reason: "missing-from-backup" }],
        (selected) => {
            confirmed = selected.map(({ path }) => path);
            return Promise.resolve({ deleted: [], needsReview: [] });
        });
    if (!review) throw new Error("Expected a review");
    await review.applyRemoteDeletions(new AbortController().signal);
    const expected = ["z/alpha.md", "a/bravo.md", "a/same.md", "z/same.md"];
    assertEquals(review.deletedInBackup, expected);
    assertEquals(confirmed, expected);
    assertEquals(review.needsReview.map(({ path }) => path), ["other.md"]);
});

Deno.test("remote deletion confirmation defaults to cancel and renders filenames as text", async () => {
    let request: ConfirmActionOptions<string> | undefined;
    const ui = {
        confirmAction: (options: ConfirmActionOptions<string>) => {
            request = options;
            return Promise.resolve("cancel");
        },
    } as UiInteractions;
    assertEquals(await confirmRemoteDeletions(ui, [await deletion("<name&value>.md")]), false);
    assertEquals(request?.defaultAction, "cancel");
    assertEquals(request?.labels?.delete, "Delete 1 local file");
    assertEquals(request?.message.includes("<code>&lt;name&amp;value&gt;.md</code>"), true);
});

Deno.test("remote deletions leave every local file in place if the catalogue check fails", async () => {
    const fixture = vaultFixture({ "alpha.md": "original" });
    const result = await applyRemoteSyncDeletions([await deletion("alpha.md")], {
        app: fixture.app,
        vault: fixture.storage,
        includes: () => true,
        verifyBackup: () => Promise.reject(new Error("Stale catalogue.")),
    }, new AbortController().signal);
    assertEquals(result, { deleted: [], needsReview: [{ path: "alpha.md", reason: "Stale catalogue." }] });
    assertEquals(fixture.trashed, []);
});

Deno.test("remote deletions recheck local contents and keep changed or failed files for review", async () => {
    const fixture = vaultFixture({
        "changed.md": "new local edit", "raced.md": "original", "excluded.md": "original",
        "failed.md": "original", "safe.md": "original",
    });
    fixture.replaceBeforeTrash.add("raced.md");
    fixture.scope.delete("excluded.md");
    fixture.trashFails.add("failed.md");
    const candidates = await Promise.all(["changed.md", "raced.md", "excluded.md", "failed.md", "safe.md", "already-missing.md"].map(deletion));
    const result = await applyRemoteSyncDeletions(candidates, {
        app: fixture.app,
        vault: fixture.storage,
        includes: (path) => path === "already-missing.md" || fixture.scope.has(path),
        verifyBackup: () => Promise.resolve(),
    }, new AbortController().signal);
    assertEquals(result.deleted, ["safe.md"]);
    assertEquals(fixture.trashed, ["safe.md"]);
    assertEquals(result.needsReview.map(({ path }) => path), ["changed.md", "raced.md", "excluded.md", "failed.md"]);
    assertEquals([...fixture.files.keys()], ["changed.md", "raced.md", "excluded.md", "failed.md"]);
});


Deno.test("remote deletions report failure when Obsidian does not remove a file", async () => {
    const fixture = vaultFixture({ "false.md": "original", "void.md": "original" });
    fixture.trashReturnsFalse.add("false.md");
    fixture.trashDoesNothing.add("void.md");
    const result = await applyRemoteSyncDeletions(
        [await deletion("false.md"), await deletion("void.md")],
        {
            app: fixture.app,
            vault: fixture.storage,
            includes: () => true,
            verifyBackup: () => Promise.resolve(),
        },
        new AbortController().signal,
    );
    assertEquals(result.deleted, []);
    assertEquals(result.needsReview.map(({ path }) => path), ["false.md", "void.md"]);
    assertEquals([...fixture.files.keys()], ["false.md", "void.md"]);
});

Deno.test("remote deletions stop when the catalogue changes between files", async () => {
    const fixture = vaultFixture({ "first.md": "original", "later.md": "original" });
    const result = await applyRemoteSyncDeletions(
        [await deletion("first.md"), await deletion("later.md")],
        {
            app: fixture.app,
            vault: fixture.storage,
            includes: () => true,
            verifyBackup: () => fixture.trashed.length === 0
                ? Promise.resolve()
                : Promise.reject(new Error("Catalogue updated between files.")),
        },
        new AbortController().signal,
    );
    assertEquals(result, {
        deleted: ["first.md"],
        needsReview: [{ path: "later.md", reason: "Catalogue updated between files." }],
    });
    assertEquals(fixture.trashed, ["first.md"]);
    assertEquals([...fixture.files.keys()], ["later.md"]);
});
