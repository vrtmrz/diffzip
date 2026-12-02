import { delay } from "octagonal-wheels/promises";
import { Archiver } from "./Archive.ts";
import { chooseEmbeddedCatalogueName, encodeCatalogue } from "./BackupCatalogue.ts";
/** Minimal progress-reporting interface used by the generator functions. */
export interface ProgressReporter {
    total: number;
    value: number;
    note: string;
    isCancelled: boolean;
}
import { applySendBatchToToc, type TocUpdate } from "./SyncPlanner.ts";
import { StorageAccessorTypes, type StorageAccessorType } from "./StorageAccessor/storage-accessor-types.ts";
import { type DiffZipBackupSettings, type FileInfo, type FileInfos, type XByteArray } from "./types.ts";
import { computeDigest, ellipsisMiddle } from "./util.ts";

/** Minimal vault-access interface used by {@link detectChangedFiles}. */
export interface VaultReader {
    readonly type?: StorageAccessorType;
    normalizePath(path: string): string;
    isFileExists(path: string): Promise<boolean>;
    stat(path: string): Promise<false | { mtime: number; size?: number }>;
    readBinary(path: string): Promise<ArrayBuffer | false>;
}
export type PrepFile = { filename: string; content: XByteArray; digest: string; mtime: number; size: number };
export type PlannedBatch = {
    files: PrepFile[];
    missingUpdates: TocUpdate[];
};
export type ArchivedBatch = {
    zipName: string;
    zipData: XByteArray;
    nextToc: FileInfos;
    batchIndex: number;
    fileCount: number;
};
const TOC_PROGRESS_INTERVAL_MS = 333;
const DIRECT_VAULT_CHECK_BATCH_SIZE = 4;
const MAX_READ_AHEAD_FILES = 32;
const MAX_READ_AHEAD_BYTES = 8 * 1024 * 1024;

async function* detectMissingFiles(
    entries: [string, FileInfo][],
    vault: VaultReader,
    progress: ProgressReporter,
    skipDeleted: boolean,
    throwIfCancelled: () => void,
    log: (message: string) => void,
    modifiedTime: number,
    onChecked: (count: number) => void,
): AsyncGenerator<TocUpdate, void, void> {
    progress.total = entries.length;
    // Normal vault lookups use Obsidian's in-memory index.
    const batchSize = vault.type === StorageAccessorTypes.DIRECT ? DIRECT_VAULT_CHECK_BATCH_SIZE : 1;
    const progressStep = Math.max(1, Math.ceil(entries.length / 100));
    let checkedEntries = 0;
    let reportedEntries = 0;
    let nextReportAt = performance.now() + TOC_PROGRESS_INTERVAL_MS;
    let nextUiTurnAt = nextReportAt;

    const checkEntry = async ([filename, info]: [string, FileInfo]) => {
        const missing = !info.missing && !(await vault.isFileExists(vault.normalizePath(filename))) && !skipDeleted;
        const now = performance.now();
        checkedEntries++;
        if (reportedEntries === 0 || checkedEntries === entries.length
            || checkedEntries - reportedEntries >= progressStep || now >= nextReportAt) {
            progress.value = checkedEntries;
            reportedEntries = checkedEntries;
            nextReportAt = now + TOC_PROGRESS_INTERVAL_MS;
        }
        if (now >= nextUiTurnAt && checkedEntries < entries.length) {
            nextUiTurnAt = now + TOC_PROGRESS_INTERVAL_MS;
            // Let the progress dialogue paint and handle cancellation during long scans.
            await delay(0);
        }
        return missing ? filename : undefined;
    };

    for (let start = 0; start < entries.length; start += batchSize) {
        throwIfCancelled();
        // Drain every started check before honouring a failure or cancellation.
        const missingPaths = batchSize === 1
            ? [await checkEntry(entries[start])]
            : (await Promise.allSettled(entries.slice(start, start + batchSize).map(checkEntry))).map((result) => {
                if (result.status === "rejected") {
                    throw result.reason;
                }
                return result.value;
            });
        throwIfCancelled();
        onChecked(Math.min(start + batchSize, entries.length));
        for (const filename of missingPaths) {
            if (filename !== undefined) {
                log(`File ${filename} is missing`);
                yield { kind: "missing", filename, modifiedTime };
            }
        }
    }
}

export async function* detectChangedFiles(
    onlyNew = false,
    skipDeleted: boolean = false,
    missingFileProgress: ProgressReporter,
    checkingProgress: ProgressReporter,
    throwIfCancelled: () => void,
    toc: FileInfos,
    allFiles: string[],
    vaultAccess: VaultReader,
    backupFolder: string,
    logMessage: (msg: string, key?: string) => void,
    logWrite: (msg: string, key?: string) => void,
    log: (msg: string, key?: string) => void,
    sep: string,
    settings: DiffZipBackupSettings,
    today: Date,
    mode: "differential" | "full" = "differential"
): AsyncGenerator<PrepFile | TocUpdate, void, void> {
    const entries = mode === "differential" ? Object.entries(toc) : [];
    const paths = allFiles.filter((path) =>
        !path.startsWith(backupFolder + sep) && !path.startsWith(settings.restoreFolder + sep)
    );
    checkingProgress.total = paths.length;

    const checkPositions = new Map<string, number>();
    if (paths.length > 0) {
        entries.forEach(([filename, entry], index) => {
            if (!entry.missing) {
                checkPositions.set(filename, index + 1);
            }
        });
    }

    let checkedThrough = 0;
    let waiting: { count: number; resume: () => void } | undefined;
    const waitForChecks = (count: number) => {
        if (count <= checkedThrough) {
            return;
        }
        // The file reader has at most one outstanding wait.
        return new Promise<void>((resume) => { waiting = { count, resume }; });
    };
    const checked = (count: number) => {
        checkedThrough = count;
        if (waiting && waiting.count <= count) {
            const { resume } = waiting;
            waiting = undefined;
            resume();
        }
    };

    let stopped = false;
    const throwIfStopped = () => {
        if (stopped) {
            throw new Error("Backup file preparation stopped.");
        }
        throwIfCancelled();
    };
    const prepareFile = async (
        path: string,
        maxBytes?: number,
    ): Promise<PrepFile | "deferred" | undefined> => {
        const exceedsBudget = (size: number | undefined) =>
            maxBytes !== undefined && (size === undefined || !(size >= 0 && size <= maxBytes));
        let deferred = false;
        throwIfStopped();
        try {
            checkingProgress.note = `Processing ${ellipsisMiddle(path)}`;
            const stat = await vaultAccess.stat(path);
            throwIfStopped();
            if (!stat) {
                logMessage(`Archiving: Could not read stat ${path}`);
                if (mode === "full") {
                    throw new Error(`Could not read stat for ${path}`);
                }
                return;
            }
            if (mode !== "full" && onlyNew && path in toc && stat.mtime <= toc[path].mtime) {
                logWrite(`${path} older than the last backup, skipping`);
                return;
            }
            if (exceedsBudget(stat.size)) {
                deferred = true;
                return "deferred";
            }
            const content = await vaultAccess.readBinary(path);
            throwIfStopped();
            if (!content) {
                logMessage(`Archiving: Could not read ${path}`);
                if (mode === "full") {
                    throw new Error(`Could not read file ${path}`);
                }
                return;
            }
            if (exceedsBudget(content.byteLength)) {
                deferred = true;
                return "deferred";
            }
            const bytes = new Uint8Array(content);
            const digest = await computeDigest(bytes);
            throwIfStopped();
            if (mode !== "full" && path in toc && toc[path].digest === digest) {
                logWrite(`${path} Not changed`);
                return;
            }
            return { filename: path, content: bytes, digest, mtime: stat.mtime, size: bytes.byteLength };
        } finally {
            if (!deferred) {
                checkingProgress.value++;
            }
        }
    };

    const readyFiles: PrepFile[] = [];
    let nextPath = 0;
    const readAhead = async () => {
        let bufferedBytes = 0;
        while (checkedThrough < entries.length && nextPath < paths.length
            && readyFiles.length < MAX_READ_AHEAD_FILES && bufferedBytes < MAX_READ_AHEAD_BYTES) {
            const path = paths[nextPath];
            const ownCheck = waitForChecks(checkPositions.get(path) ?? 0);
            if (ownCheck) {
                await ownCheck;
            }
            if (checkedThrough === entries.length) {
                return;
            }
            const file = await prepareFile(path, MAX_READ_AHEAD_BYTES - bufferedBytes);
            if (file === "deferred") {
                return;
            }
            nextPath++;
            if (file) {
                readyFiles.push(file);
                bufferedBytes += file.size;
            }
        }
    };

    const pending = readAhead();
    void pending.catch(() => undefined);
    try {
        // The planner receives every deletion before any prepared file.
        yield* detectMissingFiles(entries, vaultAccess, missingFileProgress, skipDeleted, throwIfCancelled, log, today.getTime(), checked);
        await pending;
        checkPositions.clear();
        for (let ready = readyFiles.shift(); ready; ready = readyFiles.shift()) {
            throwIfCancelled();
            yield ready;
        }
        for (; nextPath < paths.length; nextPath++) {
            const file = await prepareFile(paths[nextPath]);
            if (file && file !== "deferred") {
                yield file;
            }
        }
    } finally {
        stopped = true;
        checked(entries.length);
        await pending.catch(() => undefined);
    }
}

/**
 * Generator that groups detected items into {@link PlannedBatch}es, respecting
 * maxFilesInZip and maxTotalSizeInZip limits.
 * MissingUpdates (TocUpdate) are accumulated and flushed with the first batch
 * they encounter (or in the final batch if no file limit was triggered).
 */
export async function* planBatches(
    source: AsyncGenerator<PrepFile | TocUpdate, void, void>,
    maxFilesInZip: number,
    maxTotalSizeInZip: number,
): AsyncGenerator<PlannedBatch, void, void> {
    const pendingMissing: TocUpdate[] = [];
    let current: PrepFile[] = [];
    let currentSize = 0;

    for await (const item of source) {
        if ("kind" in item) {
            // TocUpdate — buffer until attached to the next flushed batch
            pendingMissing.push(item);
            continue;
        }
        // Oversized file → solo batch (flush current first)
        if (maxTotalSizeInZip > 0 && item.size > maxTotalSizeInZip) {
            if (current.length > 0) {
                yield { files: current, missingUpdates: pendingMissing.splice(0) };
                current = [];
                currentSize = 0;
            }
            yield { files: [item], missingUpdates: pendingMissing.splice(0) };
            continue;
        }
        const exceedsCount = maxFilesInZip > 0 && current.length >= maxFilesInZip;
        const exceedsSize =
            maxTotalSizeInZip > 0 && current.length > 0 && currentSize + item.size > maxTotalSizeInZip;
        if (exceedsCount || exceedsSize) {
            yield { files: current, missingUpdates: pendingMissing.splice(0) };
            current = [];
            currentSize = 0;
        }
        current.push(item);
        currentSize += item.size;
    }
    // Final batch — also handles "only missing updates, no changed files" case
    if (current.length > 0 || pendingMissing.length > 0) {
        yield { files: current, missingUpdates: pendingMissing.splice(0) };
    }
}

/**
 * Generator that packs planned batches into ZIP archives, one batch at a time.
 *
 * Yields each finalized {@link ArchivedBatch} before advancing to the next.
 * This provides a natural BackPressure point: the consumer (upload) must call
 * `.next()` before the generator builds the next archive, enabling a
 * pipeline where archive N+1 is built concurrently while archive N is uploaded.
 */
export async function* packBatches(
    source: AsyncGenerator<PlannedBatch, void, void>,
    makeZipName: (batchIndex: number) => string,
    toc: FileInfos,
    processedAt: number,
    throwIfCancelled: () => void,
    fileArchivedProgress: ProgressReporter,
    fileProcessingProgress: ProgressReporter,
    stringifyYaml: (obj: unknown) => string,
    fullBackupId?: string
): AsyncGenerator<ArchivedBatch, void, void> {
    let currentToc = toc;
    let batchIndex = 0;
    fileArchivedProgress.total = 0;
    fileArchivedProgress.value = 0;

    for await (const planned of source) {
        throwIfCancelled();
        const zipName = makeZipName(batchIndex);
        const { files, missingUpdates } = planned;

        fileArchivedProgress.total += files.length;
        const updates: TocUpdate[] = [...missingUpdates];
        for (const f of files) {
            updates.push({ kind: "file", filename: f.filename, digest: f.digest, mtime: f.mtime });
        }
        const nextToc = applySendBatchToToc(currentToc, updates, zipName, processedAt);
        if (fullBackupId !== undefined) {
            for (const update of updates) {
                const history = nextToc[update.filename].history;
                const appendedHistory = history[history.length - 1];
                if (appendedHistory?.zipName === zipName && appendedHistory.processed === processedAt) {
                    appendedHistory.fullBackupId = fullBackupId;
                }
            }
        }

        // Build ZIP
        const zip = new Archiver();
        fileProcessingProgress.isCancelled = false;
        for (const file of files) {
            throwIfCancelled();
            fileArchivedProgress.note = `Archiving: ${ellipsisMiddle(file.filename)}`;
            zip.addFile(file.content, file.filename, { mtime: file.mtime }, (prog, total, finished) => {
                if (!finished) {
                    fileProcessingProgress.note = `Archiving: ${ellipsisMiddle(file.filename)}`;
                    fileProcessingProgress.total = total;
                    fileProcessingProgress.value = prog;
                } else {
                    fileArchivedProgress.value++;
                    fileArchivedProgress.note = `Archived: ${ellipsisMiddle(file.filename)}`;
                    fileProcessingProgress.note = "";
                    fileProcessingProgress.isCancelled = true;
                    fileProcessingProgress.total = 0;
                    fileProcessingProgress.value = 0;
                }
            });
        }
        throwIfCancelled();
        const embeddedCatalogueName = chooseEmbeddedCatalogueName(files.map((file) => file.filename));
        zip.addFile(new Uint8Array(encodeCatalogue(nextToc, stringifyYaml)), embeddedCatalogueName, { mtime: Date.now() });
        throwIfCancelled();
        const buf = await zip.finalize();

        // ── BackPressure: yield finished archive ─────────────────────────────
        // Consumer (upload) must call .next() to resume; that .next() also kicks
        // off building the NEXT batch — achieving pipeline parallelism.
        yield { zipName, zipData: buf, nextToc, batchIndex, fileCount: files.length };

        // Runs when consumer calls .next() (i.e. while next batch is building)
        currentToc = nextToc;
        batchIndex++;
    }
}
