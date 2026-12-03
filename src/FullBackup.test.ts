import { listFullBackups, planFullRestore, writeBackupBatches } from "./FullBackup.ts";
import type { ArchivedBatch } from "./tasks.ts";
import type { FileInfos, XByteArray } from "./types.ts";

declare const Deno: {
    test: (name: string, fn: () => void | Promise<void>) => void;
};

function assert(condition: unknown, message: string) {
    if (!condition) throw new Error(message);
}

function assertEquals<T>(actual: T, expected: T, message: string) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(message + "\nactual  = " + JSON.stringify(actual) + "\nexpected= " + JSON.stringify(expected));
    }
}

function fileHistory(
    zipName: string,
    modified: string,
    processed: number,
    digest: string,
    fullBackupId?: string,
    missing?: boolean
) {
    return {
        zipName,
        modified,
        processed,
        digest,
        ...(fullBackupId === undefined ? {} : { fullBackupId }),
        ...(missing === undefined ? {} : { missing }),
    };
}

function makeToc(): FileInfos {
    return {
        "old.md": {
            filename: "old.md",
            digest: "old",
            mtime: 10,
            history: [
                fileHistory("old.zip", "2030-01-01T00:00:00.000Z", 100, "old"),
                fileHistory("full-a-0.zip", "2020-01-01T00:00:00.000Z", 300, "a", "full-a"),
                fileHistory("later-diff.zip", "2040-01-01T00:00:00.000Z", 400, "diff"),
            ],
        },
        "new.md": {
            filename: "new.md",
            digest: "new",
            mtime: 20,
            history: [
                fileHistory("full-a-1.zip", "2020-01-01T00:00:00.000Z", 300, "b", "full-a"),
                fileHistory("full-b-0.zip", "2020-01-01T00:00:00.000Z", 500, "c", "full-b"),
            ],
        },
        "excluded.md": {
            filename: "excluded.md",
            digest: "",
            mtime: 30,
            missing: true,
            history: [fileHistory("full-a-0.zip", "2020-01-01T00:00:00.000Z", 300, "", "full-a", true)],
        },
    };
}

function archivedBatch(zipName: string, batchIndex: number, fileCount: number, nextToc: FileInfos): ArchivedBatch {
    return {
        zipName,
        zipData: new Uint8Array(0) as XByteArray,
        nextToc,
        batchIndex,
        fileCount,
    };
}

async function* fromItems<T>(items: T[]): AsyncGenerator<T, void, void> {
    for (const item of items) {
        yield item;
    }
}

Deno.test("listFullBackups labels generations with their processed time", () => {
    const backups = listFullBackups(makeToc());
    assertEquals(
        backups,
        [
            { id: "full-b", processedAt: 500 },
            { id: "full-a", processedAt: 300 },
        ],
        "runs sharing a source mtime remain separate and are listed by execution time"
    );
});

Deno.test("planFullRestore needs only the selected run's ZIPs when other history exists", () => {
    const restorePlan = planFullRestore(makeToc(), "full-a");
    assertEquals(
        [...restorePlan.entries()],
        [
            ["full-a-0.zip", ["old.md"]],
            ["full-a-1.zip", ["new.md"]],
        ],
        "restore plan excludes an unavailable earlier ZIP and later differential ZIPs"
    );
});

Deno.test("writeBackupBatches publishes a whole-run TOC only after all ZIPs succeed", async () => {
    const firstToc: FileInfos = { "first.md": { filename: "first.md", digest: "1", mtime: 1, history: [] } };
    const finalToc: FileInfos = {
        ...firstToc,
        "second.md": { filename: "second.md", digest: "2", mtime: 2, history: [] },
    };
    const events: string[] = [];
    const result = await writeBackupBatches(
        fromItems([archivedBatch("first.zip", 0, 2, firstToc), archivedBatch("second.zip", 1, 3, finalToc)]),
        async (batch) => {
            events.push("write:" + batch.zipName);
        },
        async (toc, totalFiles) => {
            events.push(`publish:${Object.keys(toc).join(",")}:${totalFiles}`);
        },
        "whole-run"
    );

    assertEquals(
        events,
        ["write:first.zip", "write:second.zip", "publish:first.md,second.md:5"],
        "final TOC publishes once"
    );
    assertEquals(result, { totalBatches: 2, totalFiles: 5 }, "write result totals");
});

Deno.test("writeBackupBatches publishes each differential batch after its ZIP", async () => {
    const firstToc: FileInfos = { first: { filename: "first", digest: "1", mtime: 1, history: [] } };
    const secondToc: FileInfos = {
        ...firstToc,
        second: { filename: "second", digest: "2", mtime: 2, history: [] },
    };
    const events: string[] = [];

    await writeBackupBatches(
        fromItems([archivedBatch("first.zip", 0, 1, firstToc), archivedBatch("second.zip", 1, 2, secondToc)]),
        async (batch) => {
            events.push("write:" + batch.zipName);
        },
        async (toc, totalFiles) => {
            events.push(`publish:${Object.keys(toc).join(",")}:${totalFiles}`);
        },
        "per-batch"
    );

    assertEquals(
        events,
        ["write:first.zip", "publish:first:1", "write:second.zip", "publish:first,second:3"],
        "each TOC follows its ZIP"
    );
});

Deno.test("writeBackupBatches does not publish an empty whole-run generation", async () => {
    let publishCount = 0;
    const result = await writeBackupBatches(
        fromItems([]),
        async () => {},
        async () => {
            publishCount++;
        },
        "whole-run"
    );

    assertEquals(result, { totalBatches: 0, totalFiles: 0 }, "empty run result");
    assertEquals(publishCount, 0, "empty run has no completed TOC publication");
});

Deno.test("writeBackupBatches does not publish a run when scanning a later batch fails", async () => {
    let publishCount = 0;
    let producerClosed = false;
    async function* batches(): AsyncGenerator<ArchivedBatch, void, void> {
        try {
            yield archivedBatch("first.zip", 0, 1, {
                first: { filename: "first", digest: "1", mtime: 1, history: [] },
            });
            throw new Error("scan failed");
        } finally {
            producerClosed = true;
        }
    }

    let failure: unknown;
    try {
        await writeBackupBatches(
            batches(),
            async () => {},
            async () => {
                publishCount++;
            },
            "whole-run"
        );
    } catch (error) {
        failure = error;
    }

    assert(failure instanceof Error && failure.message === "scan failed", "propagates the scan failure");
    assertEquals(publishCount, 0, "does not publish the incomplete generation");
    assert(producerClosed, "closes the producer after the scan failure");
});

Deno.test("writeBackupBatches awaits and closes the prefetched producer after a sink failure", async () => {
    let producerClosed = false;
    let writes = 0;
    let releasePrefetched!: () => void;
    let markPrefetchedStarted!: () => void;
    const prefetchedGate = new Promise<void>((resolve) => {
        releasePrefetched = resolve;
    });
    const prefetchedStarted = new Promise<void>((resolve) => {
        markPrefetchedStarted = resolve;
    });
    async function* batches(): AsyncGenerator<ArchivedBatch, void, void> {
        try {
            yield archivedBatch("first.zip", 0, 1, {});
            markPrefetchedStarted();
            await prefetchedGate;
            yield archivedBatch("second.zip", 1, 1, {});
        } finally {
            producerClosed = true;
        }
    }

    let failure: unknown;
    let settled = false;
    let publishCount = 0;
    const operation = writeBackupBatches(
        batches(),
        async () => {
            writes++;
            throw new Error("sink failed");
        },
        async () => {
            publishCount++;
        },
        "whole-run"
    );
    const settlement = operation.then(
        () => {
            settled = true;
        },
        (error) => {
            settled = true;
            failure = error;
        }
    );

    await prefetchedStarted;
    await Promise.resolve();
    assert(!settled, "waits for the in-flight prefetch to settle");
    releasePrefetched();
    await settlement;

    assert(failure instanceof Error && failure.message === "sink failed", "propagates the sink failure");
    assertEquals(writes, 1, "does not write the prefetched batch after failure");
    assertEquals(publishCount, 0, "does not publish a failed whole-run generation");
    assert(producerClosed, "waits for and closes the prefetched producer");
});
