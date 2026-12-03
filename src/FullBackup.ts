import type { ArchivedBatch } from "./tasks.ts";
import type { FileInfos } from "./types.ts";

export type FullBackupRun = {
    id: string;
    processedAt: number;
};

export function listFullBackups(toc: FileInfos): FullBackupRun[] {
    const processedAtById = new Map<string, number>();

    for (const fileInfo of Object.values(toc)) {
        for (const history of fileInfo.history ?? []) {
            const processedAt = history.processed;
            if (
                !history.fullBackupId ||
                history.missing ||
                typeof processedAt !== "number" ||
                !Number.isFinite(processedAt)
            ) {
                continue;
            }

            processedAtById.set(
                history.fullBackupId,
                Math.max(processedAtById.get(history.fullBackupId) ?? processedAt, processedAt)
            );
        }
    }

    return [...processedAtById.entries()]
        .map(([id, processedAt]) => ({ id, processedAt }))
        .sort((a, b) => b.processedAt - a.processedAt || a.id.localeCompare(b.id));
}

export function planFullRestore(toc: FileInfos, id: string): Map<string, string[]> {
    const pathsByZip = new Map<string, Set<string>>();

    for (const [filename, fileInfo] of Object.entries(toc)) {
        for (const history of fileInfo.history ?? []) {
            if (history.fullBackupId !== id || history.missing || !history.zipName) {
                continue;
            }

            let paths = pathsByZip.get(history.zipName);
            if (!paths) {
                paths = new Set<string>();
                pathsByZip.set(history.zipName, paths);
            }
            paths.add(filename);
        }
    }

    return new Map(
        [...pathsByZip.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([zipName, paths]) => [zipName, [...paths].sort()])
    );
}

export async function writeBackupBatches(
    batches: AsyncGenerator<ArchivedBatch, void, void>,
    writeZip: (batch: ArchivedBatch) => Promise<void>,
    publishToc: (toc: FileInfos, totalFiles: number) => Promise<void>,
    publication: "per-batch" | "whole-run",
    onBatchWritten?: (batch: ArchivedBatch) => void
): Promise<{ totalBatches: number; totalFiles: number }> {
    const producer = batches[Symbol.asyncIterator]();
    let pending: Promise<IteratorResult<ArchivedBatch, void>> | undefined;
    let finalToc: FileInfos | undefined;
    let totalBatches = 0;
    let totalFiles = 0;

    const prefetch = () => {
        pending = producer.next();
        void pending.catch(() => undefined);
    };

    try {
        prefetch();
        while (pending) {
            const result = await pending;
            pending = undefined;
            if (result.done) {
                break;
            }

            const batch = result.value;
            // Keep one archive preparing while this batch is written.
            prefetch();
            await writeZip(batch);
            finalToc = batch.nextToc;
            totalBatches++;
            totalFiles += batch.fileCount;
            onBatchWritten?.(batch);

            if (publication === "per-batch") {
                await publishToc(batch.nextToc, totalFiles);
            }
        }

        if (publication === "whole-run" && finalToc) {
            await publishToc(finalToc, totalFiles);
        }

        return { totalBatches, totalFiles };
    } catch (error) {
        const inFlight = pending;
        pending = undefined;
        if (inFlight) {
            await inFlight.catch(() => undefined);
        }
        try {
            await producer.return(undefined);
        } catch {
            // Preserve the write or publication error that stopped this run.
        }
        throw error;
    }
}
