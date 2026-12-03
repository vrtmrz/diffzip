/**
 * Tests for detectChangedFiles, planBatches, and packBatches generators.
 *
 * packBatches uses Archiver which relies on window.setTimeout — polyfill first.
 */
if (typeof window === "undefined") {
    (globalThis as unknown as Record<string, unknown>).window = globalThis;
    (globalThis as unknown as Record<string, unknown>).activeWindow = globalThis;
}

import { detectChangedFiles, packBatches, planBatches, type PrepFile, type ProgressReporter, type VaultReader } from "./tasks.ts";
import type { TocUpdate } from "./SyncPlanner.ts";
import type { FileInfo, FileInfos } from "./types.ts";
import { DEFAULT_SETTINGS, InfoFile } from "./types.ts";
import { chooseEmbeddedCatalogueName } from "./BackupCatalogue.ts";
import { computeDigest } from "./util.ts";
import { Extractor } from "./Archive.ts";
import { StorageAccessorTypes } from "./StorageAccessor/storage-accessor-types.ts";


declare const Deno: {
    test: (name: string, fn: () => void | Promise<void>) => void;
};

// ── assertion helpers ──────────────────────────────────────────────────────────

function assert(condition: unknown, message: string) {
    if (!condition) throw new Error(message);
}

function assertEquals<T>(actual: T, expected: T, message: string) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${message}\nactual  = ${JSON.stringify(actual)}\nexpected= ${JSON.stringify(expected)}`);
    }
}

// ── generator helpers ─────────────────────────────────────────────────────────

async function* fromItems<T>(items: T[]): AsyncGenerator<T, void, void> {
    for (const item of items) yield item;
}

async function collect<T>(gen: AsyncGenerator<T, void, void>): Promise<T[]> {
    const out: T[] = [];
    for await (const item of gen) out.push(item);
    return out;
}

// ── stub factories ─────────────────────────────────────────────────────────────

/** Minimal ProgressFragment-compatible stub (uses only setters). */
function mockProgress(): ProgressReporter {
    return { total: 0, value: 0, note: "", isCancelled: false };
}

/** StorageAccessor stub backed by an in-memory file map. */
function makeVault(
    files: Record<string, { content: ArrayBuffer; mtime: number }>,
): VaultReader {
    return {
        normalizePath: (p: string) => p,
        isFileExists: async (p: string) => p in files,
        stat: async (p: string) => (p in files ? { mtime: files[p].mtime, size: files[p].content.byteLength } : false),
        readBinary: async (p: string) => (p in files ? files[p].content : false),
    };
}

async function withPerformanceNow(now: () => number, run: () => Promise<void>) {
    const originalNow = Object.getOwnPropertyDescriptor(performance, "now");
    Object.defineProperty(performance, "now", { configurable: true, value: now });
    try {
        await run();
    } finally {
        if (originalNow) {
            Object.defineProperty(performance, "now", originalNow);
        } else {
            Reflect.deleteProperty(performance, "now");
        }
    }
}

function textBuffer(s: string): ArrayBuffer {
    return new TextEncoder().encode(s).buffer as ArrayBuffer;
}

function text(bytes: Uint8Array<ArrayBuffer>): string {
    return new TextDecoder().decode(bytes);
}

/** Bare-minimum FileInfo entry. */
function tocEntry(digest: string, mtime = 1000): FileInfo {
    return { filename: "", digest, mtime, history: [] };
}

function makeFile(filename: string, size: number): PrepFile {
    return {
        filename,
        content: new Uint8Array(size) as unknown as Uint8Array<ArrayBuffer>,
        digest: `d-${filename}`,
        mtime: 1577836800000, // 2020-01-01 UTC
        size,
    };
}

function missing(filename: string): TocUpdate {
    return { kind: "missing", filename, modifiedTime: 2000 };
}

// ─────────────────────────────────────────────────────────────────────────────
// planBatches
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("planBatches: empty source yields nothing", async () => {
    const result = await collect(planBatches(fromItems([]), 10, 100));
    assertEquals(result.length, 0, "no batches from empty source");
});

Deno.test("planBatches: only TocUpdates → one batch with empty files", async () => {
    const items = [missing("gone.md"), missing("also-gone.md")];
    const [batch] = await collect(planBatches(fromItems(items), 10, 0));
    assert(batch !== undefined, "should yield one batch");
    assertEquals(batch.files.length, 0, "batch files must be empty");
    assertEquals(
        batch.missingUpdates.map((u) => u.filename),
        ["gone.md", "also-gone.md"],
        "all missing updates in the single batch",
    );
});

Deno.test("planBatches: files within limits → one batch, no missingUpdates", async () => {
    const items = [makeFile("a.md", 5), makeFile("b.md", 3)];
    const result = await collect(planBatches(fromItems(items), 10, 100));
    assertEquals(result.length, 1, "single batch");
    assertEquals(
        result[0].files.map((f) => f.filename),
        ["a.md", "b.md"],
        "both files in batch",
    );
    assertEquals(result[0].missingUpdates.length, 0, "no missing updates");
});

Deno.test("planBatches: exceeds file-count limit → splits, missingUpdates on first", async () => {
    // 1 missing + 4 files, maxFiles=2
    const items: (PrepFile | TocUpdate)[] = [
        missing("del.md"),
        makeFile("a.md", 1),
        makeFile("b.md", 1),
        makeFile("c.md", 1),
        makeFile("d.md", 1),
    ];
    const result = await collect(planBatches(fromItems(items), 2, 0));
    assertEquals(result.length, 2, "two batches");
    assertEquals(result[0].files.map((f) => f.filename), ["a.md", "b.md"], "first batch files");
    assertEquals(
        result[0].missingUpdates.map((u) => u.filename),
        ["del.md"],
        "missingUpdates flushed with first batch",
    );
    assertEquals(result[1].files.map((f) => f.filename), ["c.md", "d.md"], "second batch files");
    assertEquals(result[1].missingUpdates.length, 0, "second batch has no missingUpdates");
});

Deno.test("planBatches: exceeds total-size limit → splits batches", async () => {
    // a=6, b=6, c=4; maxSize=10 → [a+b=12 > 10, flush after a] → [a],[b,c=10]
    const items = [makeFile("a.md", 6), makeFile("b.md", 6), makeFile("c.md", 4)];
    const result = await collect(planBatches(fromItems(items), 0, 10));
    assertEquals(result.length, 2, "two size-based batches");
    assertEquals(result[0].files.map((f) => f.filename), ["a.md"], "first batch: a alone");
    assertEquals(result[1].files.map((f) => f.filename), ["b.md", "c.md"], "second batch: b+c fit");
});

Deno.test("planBatches: oversized file → solo batch, flushes current accumulation first", async () => {
    // a=4, huge=15 (> maxSize=10), b=3
    const items = [makeFile("a.md", 4), makeFile("huge.bin", 15), makeFile("b.md", 3)];
    const result = await collect(planBatches(fromItems(items), 0, 10));
    assertEquals(result.length, 3, "three batches");
    assertEquals(result[0].files.map((f) => f.filename), ["a.md"], "first: a");
    assertEquals(result[1].files.map((f) => f.filename), ["huge.bin"], "second: huge solo");
    assertEquals(result[2].files.map((f) => f.filename), ["b.md"], "third: b");
});

Deno.test("planBatches: missingUpdates interleaved with files go into next flush", async () => {
    // missing1 then file-a, then missing2, then file-b → both flush at the end
    const items: (PrepFile | TocUpdate)[] = [
        missing("gone1.md"),
        makeFile("a.md", 1),
        missing("gone2.md"),
        makeFile("b.md", 1),
    ];
    // no limits → single batch at the end
    const result = await collect(planBatches(fromItems(items), 0, 0));
    assertEquals(result.length, 1, "single batch");
    assertEquals(result[0].files.map((f) => f.filename), ["a.md", "b.md"], "all files");
    assertEquals(
        result[0].missingUpdates.map((u) => u.filename).sort(),
        ["gone1.md", "gone2.md"],
        "both missing updates in the batch",
    );
});

// ─────────────────────────────────────────────────────────────────────────────
// detectChangedFiles
// ─────────────────────────────────────────────────────────────────────────────

const baseSettings = { ...DEFAULT_SETTINGS, restoreFolder: "restored" };
const today = new Date(3000);

Deno.test("detectChangedFiles: new file (not in TOC) is yielded as PrepFile", async () => {
    const content = textBuffer("hello");
    const vault = makeVault({ "note.md": { content, mtime: 1000 } });
    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            {}, ["note.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 1, "one item yielded");
    const item = results[0];
    assert(!("kind" in item), "should be a PrepFile, not TocUpdate");
    const file = item as PrepFile;
    assertEquals(file.filename, "note.md", "filename");
    assertEquals(file.size, 5, "size (5 bytes = 'hello')");
});

Deno.test("detectChangedFiles: unchanged file (same digest) is not yielded", async () => {
    const content = textBuffer("unchanged content");
    const arr = new Uint8Array(content);
    const digest = await computeDigest(arr);

    const toc: FileInfos = { "note.md": { ...tocEntry(digest, 1000), filename: "note.md" } };
    const vault = makeVault({ "note.md": { content, mtime: 1000 } });

    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            toc, ["note.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 0, "unchanged file must not be yielded");
});

Deno.test("detectChangedFiles: changed file (different digest) is yielded as PrepFile", async () => {
    const content = textBuffer("new content");
    const toc: FileInfos = { "note.md": { ...tocEntry("old-digest", 1000), filename: "note.md" } };
    const vault = makeVault({ "note.md": { content, mtime: 1000 } });

    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            toc, ["note.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 1, "changed file must be yielded");
    assert(!("kind" in results[0]), "should be PrepFile");
});

Deno.test("detectChangedFiles: file in TOC but missing from vault yields TocUpdate", async () => {
    const toc: FileInfos = { "gone.md": { ...tocEntry("some-digest"), filename: "gone.md" } };
    const vault = makeVault({}); // vault is empty

    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            toc, [], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 1, "one item for missing file");
    const item = results[0];
    assert("kind" in item, "should be TocUpdate");
    const update = item as TocUpdate;
    assert(update.kind === "missing", "kind must be 'missing'");
    assertEquals(update.filename, "gone.md", "filename");
});

Deno.test("detectChangedFiles: checks the catalogue in order while limiting progress updates", async () => {
    const paths = Array.from({ length: 1000 }, (_, index) => `file-${index}.md`);
    const missingPath = paths[410];
    const alreadyDeleted = paths[419];
    const toc: FileInfos = Object.fromEntries(paths.map((path) => [path, {
        ...tocEntry("stored-digest"), filename: path, missing: path === alreadyDeleted,
    }]));
    const checked: string[] = [];
    const vault = makeVault({});
    vault.isFileExists = async (path) => {
        checked.push(path);
        return path !== missingPath;
    };
    const updates: number[] = [];
    const missingProgress: ProgressReporter = {
        total: 0, note: "", isCancelled: false,
        get value() { return updates.at(-1) ?? 0; },
        set value(count) { updates.push(count); },
    };

    const changes = await collect(detectChangedFiles(
        false, false, missingProgress, mockProgress(), () => {},
        toc, [], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
    ));

    assertEquals(checked, paths.filter((path) => path !== alreadyDeleted), "existing entries must be checked in order");
    assertEquals(changes, [{ kind: "missing", filename: missingPath, modifiedTime: today.getTime() }],
        "only the newly absent file should be marked missing");
    assertEquals(missingProgress.total, paths.length, "all catalogue entries contribute to the total");
    assertEquals(updates[0], 1, "progress should be visible at the first entry");
    assertEquals(updates.at(-1), paths.length, "completion should report the exact entry count");
    assert(updates.length <= 101, `expected at most 101 progress updates, saw ${updates.length}`);
});

Deno.test("detectChangedFiles: reports progress after 200 ms even below one percent", async () => {
    const paths = Array.from({ length: 1000 }, (_, index) => `file-${index}.md`);
    const toc: FileInfos = Object.fromEntries(paths.map((path) => [path, tocEntry("stored-digest")]));
    const vault = makeVault({});
    let checked = 0;
    let now = 0;
    vault.isFileExists = async () => {
        checked++;
        if (checked === 2) {
            now = 199;
        } else if (checked === 3) {
            now = 200;
        }
        return true;
    };
    const updates: number[] = [];
    const progress: ProgressReporter = {
        ...mockProgress(),
        get value() { return updates.at(-1) ?? 0; },
        set value(count) { updates.push(count); },
    };

    await withPerformanceNow(() => now, async () => {
        await collect(detectChangedFiles(
            false, false, progress, mockProgress(), () => {},
            toc, [], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ));
    });

    assertEquals(updates.slice(0, 3), [1, 3, 13], "report on time or count from the previous update");
    assertEquals(updates.at(-1), paths.length, "completion reports every examined entry");
});

Deno.test("detectChangedFiles: limits progress updates for file contents", async () => {
    const paths = Array.from({ length: 1000 }, (_, index) => `file-${index}.md`);
    const content = textBuffer("contents");
    const vault = makeVault(Object.fromEntries(paths.map((path) => [path, { content, mtime: today.getTime() }])));
    const updates: number[] = [];
    const notes: string[] = [];
    const progress: ProgressReporter = {
        ...mockProgress(),
        get value() { return updates.at(-1) ?? 0; },
        set value(count) { updates.push(count); },
        get note() { return notes.at(-1) ?? ""; },
        set note(text) { notes.push(text); },
    };
    let now = 0;
    let checked = 0;
    const stat = vault.stat;
    vault.stat = async (path) => {
        checked++;
        if (checked === 1) {
            assertEquals(progress.note, "Processing file-0.md", "show the first path before reading");
        } else if (checked === 2) {
            now = 199;
        } else if (checked === 3) {
            now = 200;
        }
        return await stat(path);
    };

    await withPerformanceNow(() => now, async () => {
        const files = await collect(detectChangedFiles(
            false, false, mockProgress(), progress, () => {},
            {}, paths, vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today, "full",
        ));
        assertEquals(files.map((file) => file.filename), paths, "check every file in Vault order");
    });

    assertEquals(progress.total, paths.length, "count every eligible file");
    assertEquals(updates.slice(0, 3), [1, 3, 13], "report on time or count from the previous update");
    assertEquals(notes.slice(0, 3), ["Processing file-0.md", "Processing file-2.md", "Processing file-12.md"],
        "sample the file name at the same cadence as the count");
    assertEquals(updates.at(-1), paths.length, "report completion even below the next threshold");
    assertEquals(notes.at(-1), "Processing file-999.md", "show the last checked file");
    assertEquals(notes.length, updates.length, "avoid rewriting the note for intermediate files");
});

Deno.test("detectChangedFiles: bounds direct vault checks and emits deletions in catalogue order", async () => {
    const paths = Array.from({ length: 10 }, (_, index) => `file-${index}.md`);
    const absent = new Set([paths[0], paths[1]]);
    const alreadyDeleted = paths[4];
    const toc: FileInfos = Object.fromEntries(paths.map((path) => [path, {
        ...tocEntry("stored-digest"), missing: path === alreadyDeleted,
    }]));
    const vault = { ...makeVault({}), type: StorageAccessorTypes.DIRECT };
    const started: string[] = [];
    const finished: string[] = [];
    let peak = 0;
    vault.isFileExists = async (path) => {
        started.push(path);
        peak = Math.max(peak, started.length - finished.length);
        if (path === paths[0]) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        } else {
            await Promise.resolve();
        }
        finished.push(path);
        return !absent.has(path);
    };
    const changes = await collect(detectChangedFiles(
        false, false, mockProgress(), mockProgress(), () => {},
        toc, ["new.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
    ));

    assertEquals(peak, 4, "at most four adapter checks should run together");
    assertEquals(started, paths.filter((path) => path !== alreadyDeleted), "skip previously missing entries");
    assertEquals(finished[0], paths[1], "the fixture completes the second check before the first");
    assertEquals(changes, [...absent].map((filename) => ({
        kind: "missing", filename, modifiedTime: today.getTime(),
    })), "the catalogue receives deletions in its original order");
    assertEquals(finished.length, paths.length - 1, "the scan must finish every applicable existence check");
});

for (const reason of ["cancellation", "failure"] as const) {
    Deno.test(`detectChangedFiles: drains direct vault checks on ${reason}`, async () => {
        const paths = Array.from({ length: 8 }, (_, index) => `file-${index}.md`);
        const toc: FileInfos = Object.fromEntries(paths.map((path) => [path, tocEntry("stored-digest")]));
        const vault = { ...makeVault({}), type: StorageAccessorTypes.DIRECT };
        const stopped = new Error(reason);
        let cancelled = false;
        const started: string[] = [];
        const finished: string[] = [];
        vault.isFileExists = async (filename) => {
            started.push(filename);
            try {
                if (filename === paths[0]) {
                    await Promise.resolve();
                    if (reason === "failure") {
                        throw stopped;
                    }
                    cancelled = true;
                } else {
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
                }
                return false;
            } finally {
                finished.push(filename);
            }
        };
        vault.stat = async () => {
            throw new Error("The file scan must not start after a stop");
        };
        const throwIfCancelled = () => {
            if (cancelled) {
                throw stopped;
            }
        };

        const source = detectChangedFiles(
            false, false, mockProgress(), mockProgress(), throwIfCancelled,
            toc, [paths[4]], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        );
        let failure: unknown;
        try {
            await source.next();
        } catch (error) {
            failure = error;
        } finally {
            await source.return();
        }

        assert(failure === stopped, "a stopped check must not yield a deletion");
        assertEquals(started, paths.slice(0, 4), "no further checks after a stop");
        assertEquals(finished.length, started.length, "all started checks must settle before returning");
    });
}

Deno.test("differential backup: prepares content during TOC checks and puts late deletions in the first ZIP", async () => {
    const toc: FileInfos = {
        "changed.md": tocEntry("old-digest"),
        "gone.md": tocEntry("deleted-digest"),
    };
    const vault = makeVault({
        "changed.md": { content: textBuffer("new contents"), mtime: 1577836800000 },
        "new.md": { content: textBuffer("new file"), mtime: 1577836800000 },
    });
    const readBinary = vault.readBinary.bind(vault);
    let changedPathChecked = false;
    let lateCheckFinished = false;
    let readAhead = false;
    vault.isFileExists = async (path) => {
        if (path === "changed.md") {
            changedPathChecked = true;
            return true;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lateCheckFinished = true;
        return false;
    };
    vault.readBinary = async (path) => {
        if (path === "changed.md") {
            assert(changedPathChecked, "check the same path for deletion before reading it");
            readAhead = !lateCheckFinished;
        }
        return await readBinary(path);
    };

    const changes = detectChangedFiles(
        false, false, mockProgress(), mockProgress(), () => {},
        toc, ["changed.md", "new.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
    );
    const batches = await collect(packBatches(
        planBatches(changes, 1, 0), (i) => `backup-${i}.zip`, toc, today.getTime(),
        () => {}, mockProgress(), mockProgress(), JSON.stringify,
    ));

    assert(readAhead, "start reading files while the last deletion check is pending");
    assertEquals(batches.map((batch) => batch.fileCount), [1, 1], "the ZIP count limit still applies");
    assertEquals(batches[0].nextToc["gone.md"].missing, true, "include the late deletion in the first catalogue");
    const firstZip = await extractZipText(batches[0].zipData);
    assertEquals(firstZip["changed.md"], "new contents", "include the first changed file in the first ZIP");
    assertEquals(parseBackupInfo(firstZip[InfoFile])["gone.md"].missing, true, "embed the merged catalogue");
});

Deno.test("differential backup: starts a ready path while another check in its group is pending", async () => {
    const toc: FileInfos = {
        "slow.md": tocEntry("old slow"),
        "ready.md": tocEntry("old ready"),
    };
    const vault = { ...makeVault({
        "slow.md": { content: textBuffer("slow change"), mtime: today.getTime() },
        "ready.md": { content: textBuffer("ready change"), mtime: today.getTime() },
    }), type: StorageAccessorTypes.DIRECT };
    const readBinary = vault.readBinary.bind(vault);
    let slowCheckFinished = false;
    let readyReadEarly = false;
    vault.isFileExists = async (path) => {
        if (path === "slow.md") {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            slowCheckFinished = true;
        }
        return true;
    };
    vault.readBinary = async (path) => {
        if (path === "ready.md") {
            readyReadEarly = !slowCheckFinished;
        }
        return await readBinary(path);
    };

    const changes = await collect(detectChangedFiles(
        false, false, mockProgress(), mockProgress(), () => {},
        toc, ["slow.md", "ready.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
    ));

    assert(readyReadEarly, "hand off a checked path while the other lookup is still pending");
    assertEquals(changes.map((change) => change.filename), ["slow.md", "ready.md"],
        "preserve Vault order when handing prepared files to the ZIP planner");
});

Deno.test("differential backup: reports a speculative read failure in Vault order", async () => {
    const toc: FileInfos = {
        "later.md": tocEntry("old later"),
        "first.md": tocEntry("old first"),
        "second.md": tocEntry("old second"),
    };
    const vault = { ...makeVault(Object.fromEntries(Object.keys(toc).map((path) => [path, {
        content: textBuffer(path), mtime: today.getTime(),
    }]))), type: StorageAccessorTypes.DIRECT };
    const readBinary = vault.readBinary.bind(vault);
    const failure = new Error("Later read failed");
    vault.isFileExists = async (path) => {
        if (path !== "later.md") {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        return true;
    };
    vault.readBinary = async (path) => {
        if (path === "later.md") {
            throw failure;
        }
        return await readBinary(path);
    };

    const batches = planBatches(detectChangedFiles(
        false, false, mockProgress(), mockProgress(), () => {},
        toc, ["first.md", "second.md", "later.md"], vault, "backups",
        () => {}, () => {}, () => {}, "/", baseSettings, today,
    ), 1, 0);
    try {
        let first: IteratorResult<import("./tasks.ts").PlannedBatch, void> | undefined;
        try {
            first = await batches.next();
        } catch (error) {
            assert(error !== failure, "a later speculative failure must allow the earlier batch to be produced");
            throw error;
        }
        assert(first && !first.done, "produce the first batch before the later exception");
        if (first && !first.done) {
            assertEquals(first.value.files.map((file) => file.filename), ["first.md"], "preserve the first batch");
        }
        let caught: unknown;
        try {
            await batches.next();
        } catch (error) {
            caught = error;
        }
        assert(caught === failure, "propagate the original error at the later path");
    } finally {
        await batches.return();
    }
});

Deno.test("differential backup: scans paths left behind when the read-ahead stream closes", async () => {
    const paths = Array.from({ length: 40 }, (_, i) => `new-${i}.md`);
    const toc: FileInfos = { "deleted.md": tocEntry("old deleted") };
    const vault = makeVault(Object.fromEntries(paths.map((path) => [path, {
        content: textBuffer(path), mtime: today.getTime(),
    }])));
    const reads: string[] = [];
    const readBinary = vault.readBinary.bind(vault);
    let releaseCheck = () => {};
    const pendingCheck = new Promise<void>((resolve) => { releaseCheck = resolve; });
    vault.isFileExists = async () => {
        await pendingCheck;
        return false;
    };
    vault.readBinary = async (path) => {
        if (reads.length === 0) {
            releaseCheck();
        }
        reads.push(path);
        return await readBinary(path);
    };
    const timeout = setTimeout(releaseCheck, 1000);
    try {
        const changes = await collect(detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            toc, paths, vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ));
        assertEquals(reads, paths, "read each current file once despite discarding queued work");
        assertEquals(changes.map((change) => change.filename), ["deleted.md", ...paths],
            "emit every file and preserve the deletion barrier");
    } finally {
        clearTimeout(timeout);
    }
});

Deno.test("differential backup: defers file bytes above the read-ahead budget", async () => {
    const toc: FileInfos = { "gone.md": tocEntry("deleted-digest") };
    const content = new ArrayBuffer(5 * 1024 * 1024);
    const vault = makeVault({
        "first.bin": { content, mtime: today.getTime() },
        "second.bin": { content, mtime: today.getTime() },
    });
    const stat = vault.stat.bind(vault);
    const readBinary = vault.readBinary.bind(vault);
    let releaseCheck = () => {};
    const lastCheck = new Promise<void>((resolve) => { releaseCheck = resolve; });
    let checked = false;
    const earlyReads: string[] = [];
    vault.isFileExists = async () => {
        await lastCheck;
        checked = true;
        return false;
    };
    vault.stat = async (path) => {
        const info = await stat(path);
        if (path === "second.bin" && info) {
            if (checked) {
                return { ...info, mtime: info.mtime + 1000 };
            }
            // Its bytes must wait even though its size is now available.
            setTimeout(releaseCheck, 0);
        }
        return info;
    };
    vault.readBinary = async (path) => {
        if (!checked) {
            earlyReads.push(path);
        }
        return await readBinary(path);
    };

    const timeout = setTimeout(releaseCheck, 1000);
    try {
        const changes = await collect(detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            toc, ["first.bin", "second.bin"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ));
        assertEquals(earlyReads, ["first.bin"], "pause before reading a second file that would exceed the budget");
        assertEquals(changes.map((change) => change.filename), ["gone.md", "first.bin", "second.bin"],
            "continue the scan in order after the catalogue is ready");
        const second = changes[2];
        assert(!("kind" in second) && second.mtime === today.getTime() + 1000,
            "read fresh metadata after deferring a file");
    } finally {
        clearTimeout(timeout);
    }
});

Deno.test("differential backup: rechecks metadata if a file changes size during read-ahead", async () => {
    const toc: FileInfos = { "gone.md": tocEntry("old-digest") };
    const newContents = textBuffer("new version");
    const vault = makeVault({});
    let releaseCheck = () => {};
    const lastCheck = new Promise<void>((resolve) => { releaseCheck = resolve; });
    let catalogueReady = false;
    let reads = 0;
    vault.isFileExists = async () => {
        await lastCheck;
        catalogueReady = true;
        return false;
    };
    vault.stat = async () => catalogueReady
        ? { mtime: 2000, size: newContents.byteLength }
        : { mtime: 1000, size: 1 };
    vault.readBinary = async () => {
        reads++;
        if (!catalogueReady) {
            setTimeout(releaseCheck, 0);
        }
        return newContents;
    };

    const timeout = setTimeout(releaseCheck, 1000);
    try {
        const changes = await collect(detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            toc, ["new.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ));
        assertEquals(reads, 2, "retry a changed-size file after catalogue checks");
        const file = changes[1];
        assert(!("kind" in file) && file.mtime === 2000, "use the metadata from the retried read");
    } finally {
        clearTimeout(timeout);
    }
});

Deno.test("differential backup: drains an active read when a concurrent catalogue check fails", async () => {
    const toc: FileInfos = { "gone.md": tocEntry("old-digest") };
    const vault = makeVault({
        "new.md": { content: textBuffer("new contents"), mtime: today.getTime() },
        "untouched.md": { content: textBuffer("later file"), mtime: today.getTime() },
    });
    const readBinary = vault.readBinary.bind(vault);
    const failure = new Error("Catalogue lookup failed");
    const reads: string[] = [];
    let finalReadSettled = false;
    vault.isFileExists = async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        throw failure;
    };
    vault.readBinary = async (path) => {
        reads.push(path);
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        finalReadSettled = true;
        return await readBinary(path);
    };

    const changes = detectChangedFiles(
        false, false, mockProgress(), mockProgress(), () => {},
        toc, ["new.md", "untouched.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
    );
    let caught: unknown;
    try {
        await changes.next();
    } catch (error) {
        caught = error;
    } finally {
        await changes.return();
    }

    assert(caught === failure, "preserve the original lookup error before any batch can be emitted");
    assertEquals(reads, ["new.md"], "do not start a second read after the failure");
    assert(finalReadSettled, "wait for the started read to finish");
});

Deno.test("detectChangedFiles: skipDeleted=true suppresses TocUpdate for missing file", async () => {
    const toc: FileInfos = { "gone.md": { ...tocEntry("some-digest"), filename: "gone.md" } };
    const vault = makeVault({});

    const results = await collect(
        detectChangedFiles(
            false, true /* skipDeleted */, mockProgress(), mockProgress(), () => {},
            toc, [], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 0, "skipDeleted should suppress missing TocUpdate");
});

Deno.test("detectChangedFiles: onlyNew=true skips file whose mtime has not advanced", async () => {
    const content = textBuffer("content");
    // TOC has mtime=2000; vault also reports mtime=2000 → same or older → skip
    const toc: FileInfos = { "note.md": { ...tocEntry("old-digest", 2000), filename: "note.md" } };
    const vault = makeVault({ "note.md": { content, mtime: 2000 } });

    const results = await collect(
        detectChangedFiles(
            true /* onlyNew */, false, mockProgress(), mockProgress(), () => {},
            toc, ["note.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 0, "onlyNew: mtime not advanced should be skipped");
});

Deno.test("detectChangedFiles: files inside backupFolder are excluded", async () => {
    const content = textBuffer("backup content");
    const vault = makeVault({ "backups/backup.zip": { content, mtime: 1000 } });

    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            {}, ["backups/backup.zip"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
        ),
    );
    assertEquals(results.length, 0, "files inside backupFolder must be excluded");
});

Deno.test("detectChangedFiles: stat failures are skipped and logged", async () => {
    const messages: string[] = [];
    const vault: VaultReader = {
        normalizePath: (p: string) => p,
        isFileExists: async () => true,
        stat: async () => false,
        readBinary: async () => {
            throw new Error("readBinary should not be called when stat fails");
        },
    };

    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            {}, ["statless.md"], vault, "backups", (msg) => messages.push(msg), () => {}, () => {}, "/", baseSettings, today,
        ),
    );

    assertEquals(results.length, 0, "stat failure should not yield a file");
    assertEquals(messages, ["Archiving: Could not read stat statless.md"], "stat failure should be logged");
});

Deno.test("detectChangedFiles: readBinary failures are skipped and logged", async () => {
    const messages: string[] = [];
    const vault: VaultReader = {
        normalizePath: (p: string) => p,
        isFileExists: async () => true,
        stat: async () => ({ mtime: 1000 }),
        readBinary: async () => false,
    };

    const results = await collect(
        detectChangedFiles(
            false, false, mockProgress(), mockProgress(), () => {},
            {}, ["unreadable.md"], vault, "backups", (msg) => messages.push(msg), () => {}, () => {}, "/", baseSettings, today,
        ),
    );

    assertEquals(results.length, 0, "read failure should not yield a file");
    assertEquals(messages, ["Archiving: Could not read unreadable.md"], "read failure should be logged");
});

Deno.test("detectChangedFiles: full mode includes unchanged files and creates no missing updates", async () => {
    const content = textBuffer("unchanged content");
    const digest = await computeDigest(new Uint8Array(content));
    const toc: FileInfos = {
        "unchanged.md": { ...tocEntry(digest, 1000), filename: "unchanged.md" },
        "deleted.md": { ...tocEntry("deleted-digest", 1000), filename: "deleted.md" },
    };
    const vault = makeVault({ "unchanged.md": { content, mtime: 1000 } });
    const missingProgress = mockProgress();

    const results = await collect(
        detectChangedFiles(
            true, false, missingProgress, mockProgress(), () => {},
            toc, ["unchanged.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today, "full",
        ),
    );

    assertEquals(results.length, 1, "full mode archives the unchanged file");
    assert(!("kind" in results[0]), "full mode yields a file, not a tombstone");
    assertEquals((results[0] as PrepFile).filename, "unchanged.md", "eligible file is included");
    assertEquals(missingProgress.total, 0, "full mode does not scan TOC entries for missing paths");
});

Deno.test("detectChangedFiles: full mode stops on a stat failure", async () => {
    const vault: VaultReader = {
        normalizePath: (p: string) => p,
        isFileExists: async () => true,
        stat: async () => false,
        readBinary: async () => false,
    };
    let failure: unknown;

    try {
        await collect(
            detectChangedFiles(
                false, false, mockProgress(), mockProgress(), () => {},
                {}, ["statless.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today, "full",
            ),
        );
    } catch (error) {
        failure = error;
    }

    assert(failure instanceof Error && failure.message.includes("statless.md"), "stat failure aborts the full scan");
});

Deno.test("detectChangedFiles: full mode stops on a read failure", async () => {
    const vault: VaultReader = {
        normalizePath: (p: string) => p,
        isFileExists: async () => true,
        stat: async () => ({ mtime: 1000 }),
        readBinary: async () => false,
    };
    let failure: unknown;

    try {
        await collect(
            detectChangedFiles(
                false, false, mockProgress(), mockProgress(), () => {},
                {}, ["unreadable.md"], vault, "backups", () => {}, () => {}, () => {}, "/", baseSettings, today, "full",
            ),
        );
    } catch (error) {
        failure = error;
    }

    assert(failure instanceof Error && failure.message.includes("unreadable.md"), "read failure aborts the full scan");
});

// ─────────────────────────────────────────────────────────────────────────────
// packBatches
// ─────────────────────────────────────────────────────────────────────────────

function emptyToc(): FileInfos {
    return {};
}

async function runBackupPipeline(
    files: Record<string, { content: ArrayBuffer; mtime: number }>,
    allFiles: string[],
    toc: FileInfos,
    makeZipName: (batchIndex: number) => string,
    processedAt: number,
) {
    return collect(
        packBatches(
            planBatches(
                detectChangedFiles(
                    false, false, mockProgress(), mockProgress(), () => {},
                    toc, allFiles, makeVault(files), "backups", () => {}, () => {}, () => {}, "/", baseSettings, today,
                ),
                100,
                0,
            ),
            makeZipName,
            toc,
            processedAt,
            () => {},
            mockProgress(),
            mockProgress(),
            JSON.stringify,
        ),
    );
}

async function extractZipText(zipData: Uint8Array<ArrayBuffer>): Promise<Record<string, string>> {
    const extracted: Record<string, string> = {};
    const extractor = new Extractor(
        () => true,
        async (filename, content) => {
            extracted[filename] = text(content);
        },
    );
    extractor.addZippedContent(zipData, true);
    await new Promise((res) => setTimeout(res, 100));
    return extracted;
}

function parseBackupInfo(text: string): FileInfos {
    const trimmed = text.trim();
    assert(trimmed.startsWith("```"), "backupinfo.md should start with a fenced block");
    assert(trimmed.endsWith("```"), "backupinfo.md should end with a fenced block");
    return JSON.parse(trimmed.slice(3, -3).trim()) as FileInfos;
}

Deno.test("packBatches: single batch yields ArchivedBatch with correct metadata", async () => {
    const files = [makeFile("a.md", 4), makeFile("b.md", 3)];
    const planned = fromItems([{ files, missingUpdates: [] }]);

    const results = await collect(
        packBatches(planned, (i) => `backup-${i}.zip`, emptyToc(), 9000, () => {}, mockProgress(), mockProgress(), JSON.stringify),
    );

    assertEquals(results.length, 1, "one ArchivedBatch");
    assertEquals(results[0].batchIndex, 0, "batchIndex = 0");
    assertEquals(results[0].zipName, "backup-0.zip", "zipName from makeZipName");
    assertEquals(results[0].fileCount, 2, "fileCount = 2");
});

Deno.test("packBatches: batchIndex increments across multiple batches", async () => {
    const planned = fromItems([
        { files: [makeFile("a.md", 1)], missingUpdates: [] },
        { files: [makeFile("b.md", 1)], missingUpdates: [] },
        { files: [makeFile("c.md", 1)], missingUpdates: [] },
    ]);

    const results = await collect(
        packBatches(planned, (i) => `z${i}.zip`, emptyToc(), 9000, () => {}, mockProgress(), mockProgress(), JSON.stringify),
    );

    assertEquals(results.length, 3, "three batches");
    assertEquals(results.map((r) => r.batchIndex), [0, 1, 2], "batchIndex sequence");
    assertEquals(results.map((r) => r.zipName), ["z0.zip", "z1.zip", "z2.zip"], "zipNames");
});

Deno.test("packBatches: batch with only missingUpdates yields ArchivedBatch with fileCount=0", async () => {
    const planned = fromItems([{ files: [], missingUpdates: [missing("gone.md")] }]);

    const results = await collect(
        packBatches(planned, (i) => `backup-${i}.zip`, emptyToc(), 9000, () => {}, mockProgress(), mockProgress(), JSON.stringify),
    );

    assertEquals(results.length, 1, "one batch");
    assertEquals(results[0].fileCount, 0, "fileCount = 0");
    assertEquals(results[0].batchIndex, 0, "batchIndex = 0");
});

Deno.test("packBatches: nextToc reflects file and missing TocUpdates", async () => {
    const files = [makeFile("note.md", 4)];
    const planned = fromItems([{ files, missingUpdates: [missing("gone.md")] }]);

    const [batch] = await collect(
        packBatches(planned, (_i) => "b0.zip", emptyToc(), 9000, () => {}, mockProgress(), mockProgress(), JSON.stringify),
    );

    assert("note.md" in batch.nextToc, "nextToc should contain note.md");
    assert("gone.md" in batch.nextToc, "nextToc should contain gone.md");
    assertEquals(batch.nextToc["gone.md"].missing, true, "gone.md marked missing in TOC");
    assertEquals(batch.nextToc["note.md"].missing, false, "note.md not missing in TOC");
    assertEquals(batch.nextToc["note.md"].digest, `d-note.md`, "digest from PrepFile");
    assertEquals(batch.nextToc["note.md"].history.at(-1)?.fullBackupId, undefined, "differential history is not tagged");
});

Deno.test("packBatches: fullBackupId annotates only newly appended history", async () => {
    const toc: FileInfos = {
        "note.md": {
            filename: "note.md",
            digest: "old",
            mtime: 1000,
            history: [{ zipName: "old.zip", modified: "1970-01-01T00:00:01.000Z", processed: 100, digest: "old" }],
        },
    };
    const [batch] = await collect(
        packBatches(
            fromItems([{ files: [makeFile("note.md", 4)], missingUpdates: [] }]),
            (_i) => "full-0.zip",
            toc,
            9000,
            () => {},
            mockProgress(),
            mockProgress(),
            JSON.stringify,
            "run-1",
        ),
    );

    assertEquals(batch.nextToc["note.md"].history.length, 2, "previous history is preserved");
    assertEquals(batch.nextToc["note.md"].history[0].fullBackupId, undefined, "previous history stays untagged");
    assertEquals(batch.nextToc["note.md"].history[1].fullBackupId, "run-1", "new history records the run ID");
});

Deno.test("packBatches: root backupinfo.md remains distinct from the embedded catalogue", async () => {
    const content = textBuffer("user backup information");
    const file: PrepFile = {
        filename: InfoFile,
        content: new Uint8Array(content) as PrepFile["content"],
        digest: "user-info",
        mtime: 1577836800000,
        size: content.byteLength,
    };
    const [batch] = await collect(
        packBatches(
            fromItems([{ files: [file], missingUpdates: [] }]),
            () => "backupinfo-user.zip",
            emptyToc(),
            9000,
            () => {},
            mockProgress(),
            mockProgress(),
            JSON.stringify,
        ),
    );
    const extracted = await extractZipText(batch.zipData);
    const catalogueName = chooseEmbeddedCatalogueName([InfoFile]);

    assert(catalogueName !== InfoFile, "embedded catalogue uses a distinct root member name");
    assertEquals(extracted[InfoFile], "user backup information", "user file retains its content");
    assertEquals(
        parseBackupInfo(extracted[catalogueName]),
        batch.nextToc,
        "embedded catalogue remains available under its selected name",
    );
});

Deno.test("packBatches: nested backupinfo.md paths do not collide with the embedded catalogue", async () => {
    const content = textBuffer("nested user content");
    const filename = InfoFile + "/notes.md";
    const file: PrepFile = {
        filename,
        content: new Uint8Array(content) as PrepFile["content"],
        digest: "nested-info",
        mtime: 1577836800000,
        size: content.byteLength,
    };
    const [batch] = await collect(
        packBatches(
            fromItems([{ files: [file], missingUpdates: [] }]),
            () => "backupinfo-folder.zip",
            emptyToc(),
            9000,
            () => {},
            mockProgress(),
            mockProgress(),
            JSON.stringify,
        ),
    );
    const extracted = await extractZipText(batch.zipData);
    const catalogueName = chooseEmbeddedCatalogueName([filename]);

    assert(catalogueName !== InfoFile, "embedded catalogue avoids the colliding root folder name");
    assertEquals(extracted[filename], "nested user content", "nested user file is preserved");
    assertEquals(
        parseBackupInfo(extracted[catalogueName]),
        batch.nextToc,
        "embedded catalogue remains available under its selected name",
    );
});

Deno.test("backup pipeline: incremental runs handle add, modify, delete, same-mtime modify, and recreate", async () => {
    const baseMtime = new Date("2024-06-01T00:00:00Z").getTime();
    const initialVault = {
        "unchanged.md": { content: textBuffer("same content"), mtime: baseMtime },
        "modified.md": { content: textBuffer("old content"), mtime: baseMtime + 1000 },
        "same-time-modified.md": { content: textBuffer("same time old content"), mtime: baseMtime + 2000 },
        "deleted.md": { content: textBuffer("delete me"), mtime: baseMtime + 2000 },
    };

    const [firstBackup] = await runBackupPipeline(
        initialVault,
        ["unchanged.md", "modified.md", "same-time-modified.md", "deleted.md"],
        emptyToc(),
        () => "full-0.zip",
        10_000,
    );
    assert(firstBackup !== undefined, "first run should create a full backup");

    const incrementalVault = {
        "unchanged.md": { content: textBuffer("same content"), mtime: baseMtime },
        "modified.md": { content: textBuffer("new content"), mtime: baseMtime + 3000 },
        "same-time-modified.md": { content: textBuffer("same time new content"), mtime: baseMtime + 2000 },
        "added.md": { content: textBuffer("brand new"), mtime: baseMtime + 4000 },
    };

    const [secondBackup] = await runBackupPipeline(
        incrementalVault,
        ["unchanged.md", "modified.md", "same-time-modified.md", "added.md"],
        firstBackup.nextToc,
        () => "incremental-0.zip",
        20_000,
    );
    assert(secondBackup !== undefined, "second run should create an incremental backup");
    assertEquals(secondBackup.fileCount, 3, "second ZIP should contain only added and modified files");

    const extracted = await extractZipText(secondBackup.zipData);
    assertEquals(extracted["modified.md"], "new content", "modified file content should be archived");
    assertEquals(extracted["same-time-modified.md"], "same time new content", "same-mtime modified file content should be archived");
    assertEquals(extracted["added.md"], "brand new", "new file content should be archived");
    assert(!("unchanged.md" in extracted), "unchanged file should not be archived again");
    assert(!("deleted.md" in extracted), "deleted file should not be archived as content");
    assert(InfoFile in extracted, "incremental ZIP should include backupinfo.md");

    const nextToc = secondBackup.nextToc;
    assertEquals(parseBackupInfo(extracted[InfoFile]), nextToc, "backupinfo.md should match second run nextToc");
    assertEquals(nextToc["unchanged.md"].history.length, 1, "unchanged file history should not grow");
    assertEquals(nextToc["unchanged.md"].history[0].zipName, "full-0.zip", "unchanged file should still point to full backup");
    assertEquals(nextToc["modified.md"].missing, false, "modified file should not be marked missing");
    assertEquals(nextToc["modified.md"].history.length, 2, "modified file should get a second history entry");
    assertEquals(nextToc["modified.md"].history.at(-1)?.zipName, "incremental-0.zip", "modified history should point to incremental ZIP");
    assertEquals(nextToc["same-time-modified.md"].missing, false, "same-mtime modified file should not be marked missing");
    assertEquals(nextToc["same-time-modified.md"].history.length, 2, "same-mtime modified file should get a second history entry");
    assertEquals(
        nextToc["same-time-modified.md"].history.at(-1)?.zipName,
        "incremental-0.zip",
        "same-mtime modified history should point to incremental ZIP",
    );
    assertEquals(nextToc["added.md"].history.length, 1, "new file should get one history entry");
    assertEquals(nextToc["added.md"].history[0].zipName, "incremental-0.zip", "new file should point to incremental ZIP");
    assertEquals(nextToc["deleted.md"].missing, true, "deleted file should be marked missing");
    assertEquals(nextToc["deleted.md"].history.length, 2, "deleted file should get a missing history entry");
    assertEquals(nextToc["deleted.md"].history.at(-1)?.missing, true, "latest deleted history should be marked missing");
    assertEquals(nextToc["deleted.md"].history.at(-1)?.zipName, "incremental-0.zip", "deleted history should point to incremental ZIP");

    const recreatedVault = {
        "unchanged.md": { content: textBuffer("same content"), mtime: baseMtime },
        "modified.md": { content: textBuffer("new content"), mtime: baseMtime + 3000 },
        "same-time-modified.md": { content: textBuffer("same time new content"), mtime: baseMtime + 2000 },
        "added.md": { content: textBuffer("brand new"), mtime: baseMtime + 4000 },
        "deleted.md": { content: textBuffer("reborn"), mtime: baseMtime + 5000 },
    };

    const [thirdBackup] = await runBackupPipeline(
        recreatedVault,
        ["unchanged.md", "modified.md", "same-time-modified.md", "added.md", "deleted.md"],
        secondBackup.nextToc,
        () => "recreated-0.zip",
        30_000,
    );
    assert(thirdBackup !== undefined, "third run should create a backup for the recreated file");
    assertEquals(thirdBackup.fileCount, 1, "third ZIP should contain only the recreated file");

    const thirdExtracted = await extractZipText(thirdBackup.zipData);
    assertEquals(thirdExtracted["deleted.md"], "reborn", "recreated file content should be archived");
    assert(!("unchanged.md" in thirdExtracted), "unchanged file should not be archived in third run");
    assert(!("modified.md" in thirdExtracted), "previously modified file should not be archived again in third run");
    assert(!("same-time-modified.md" in thirdExtracted), "same-mtime modified file should not be archived again in third run");
    assert(!("added.md" in thirdExtracted), "previously added file should not be archived again in third run");

    const finalToc = thirdBackup.nextToc;
    assertEquals(parseBackupInfo(thirdExtracted[InfoFile]), finalToc, "backupinfo.md should match third run nextToc");
    assertEquals(finalToc["deleted.md"].missing, false, "recreated file should clear the missing flag");
    assertEquals(finalToc["deleted.md"].history.length, 3, "recreated file should keep full history");
    assertEquals(finalToc["deleted.md"].history.at(-1)?.missing, undefined, "latest recreated history should not be marked missing");
    assertEquals(finalToc["deleted.md"].history.at(-1)?.zipName, "recreated-0.zip", "recreated history should point to third ZIP");
    assertEquals(finalToc["deleted.md"].history.at(-1)?.digest, finalToc["deleted.md"].digest, "recreated latest history digest should match TOC digest");

    const noChangeBackups = await runBackupPipeline(
        recreatedVault,
        ["unchanged.md", "modified.md", "same-time-modified.md", "added.md", "deleted.md"],
        finalToc,
        () => "empty-0.zip",
        40_000,
    );
    assertEquals(noChangeBackups.length, 0, "no-change incremental run should not create a backup");
});
