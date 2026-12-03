import { Notice, Plugin, parseYaml, stringifyYaml } from "obsidian";
import * as fflate from "fflate";
import {
    getStorageForBackup,
    getStorageForVault,
    getStorageInstance,
    getStorageTypeForBackupAccess,
    getStorageTypeForVaultAccess,
    StorageAccessorTypes,
} from "./src/storage.ts";
import { type StorageAccessor } from "./src/StorageAccessor/StorageAccessor.ts";
import { RestoreDialog } from "./src/RestoreView.ts";
import { SyncRemoteDialog } from "./src/SyncRemoteDialog.ts";
import { askSelectString } from "./src/dialog.ts";
import { Extractor } from "./src/Archive.ts";
import { computeDigest, humanReadableSize, pieces, toArrayBuffer, ellipsisMiddle } from "./src/util.ts";
import {
    AutoBackupType,
    DEFAULT_SETTINGS,
    InfoFile,
    type DiffZipBackupSettings,
    type FileInfo,
    type FileInfos,
    type NoticeWithTimer,
} from "./src/types.ts";
import { DiffZipSettingTab } from "./src/DiffZipSettingTab.ts";
import { ProgressFragment } from "./src/ProgressFragment.ts";
import { CombinedFragment } from "./src/CombinedFragment.ts";
import { SyncProgressDialog } from "./src/SyncProgressDialog.ts";
import { detectChangedFiles, planBatches, packBatches } from "./src/tasks.ts";
import { planFullRestore, writeBackupBatches } from "./src/FullBackup.ts";
import { encodeCatalogue, openBackupCatalogue, type BackupCatalogue } from "./src/BackupCatalogue.ts";
import { readBackupArchive, readBackupMember } from "./src/BackupArchive.ts";
import { createArchiveWorker } from "./src/ArchiveWorkerClient.ts";
import archiveWorkerSource from "diffzip:archive-worker";
import { checkSyncCancellation, createSyncVault, isVaultFilePath } from "./src/SyncVault.ts";
import { executeSend, PartialSendError, type SendItem } from "./src/SyncEngine.ts";
import {
    executePreservingSync, planPreservingSync,
    type PreservingSyncPlan, type PreservingSyncProgress, type PreservingSyncRemoteDeletion, type SyncVersion,
} from "./src/PreservingSync.ts";
import { applyRemoteSyncDeletions, confirmRemoteDeletions, createSyncDeletionReview } from "./src/SyncRemoteDeletions.ts";
import { delay } from "octagonal-wheels/promises";
import { createObsidianUi, type UiInteractions } from "@vrtmrz/obsidian-plugin-kit/ui";
import { confirmRestore } from "./src/restoreConfirmation.ts";
import { createDiffZipWakeLock, runWithDiffZipWakeLock, type DiffZipWakeLockLabel } from "./src/wakeLock.ts";

type BackupTarget = { storage: StorageAccessor; folder: string };
export type BackupSession = { target: BackupTarget; catalogue: BackupCatalogue };

const preservingSyncProgressTitles = {
    verify: "Verifying files",
    "read-local": "Verifying files",
    "read-remote": "Checking backup files",
    copy: "Saving conflict copies",
    push: "Push",
    replace: "Applying remote files",
} satisfies Record<Exclude<PreservingSyncProgress["stage"], "pull" | "complete">, string>;

function syncDestinationKey({ storage, folder }: BackupTarget): string {
    return JSON.stringify(storage.type === StorageAccessorTypes.S3
        ? [storage.type, storage.settings.endPoint, storage.settings.bucket, storage.normalizePath(folder)]
        : [storage.type, storage.normalizePath(folder)]);
}

function positiveMebibytes(value: number): number {
    return Number.isFinite(value) && value > 0 ? value * 1024 * 1024 : 0;
}

export default class DiffZipBackupPlugin extends Plugin {
    settings!: DiffZipBackupSettings;
    ui!: UiInteractions;
    readonly operationWakeLock = createDiffZipWakeLock();
    private syncRunning = false;
    private readonly activeArchiveWorkers = new Set<() => void>();

    runWhileAwake<T>(label: DiffZipWakeLockLabel, task: () => T | PromiseLike<T>): Promise<T> {
        return runWithDiffZipWakeLock(this.operationWakeLock, label, task);
    }

    get isMobile(): boolean {
        // @ts-ignore
        return !!this.app.isMobile;
    }
    get isDesktopMode(): boolean {
        return this.settings.desktopFolderEnabled && !this.isMobile;
    }

    get backupFolder(): string {
        if (this.settings.bucketEnabled) return this.settings.backupFolderBucket;
        return this.isDesktopMode ? this.settings.BackupFolderDesktop : this.settings.backupFolderMobile;
    }

    _backups!: StorageAccessor;
    get backups(): StorageAccessor {
        const type = getStorageTypeForBackupAccess(this);
        if (!this._backups || this._backups.type != type) {
            this._backups = getStorageForBackup(this);
        }
        return this._backups;
    }
    _vaultAccess!: StorageAccessor;
    get vaultAccess(): StorageAccessor {
        const type = getStorageTypeForVaultAccess(this);
        if (!this._vaultAccess || this._vaultAccess.type != type) {
            this._vaultAccess = getStorageForVault(this);
        }
        return this._vaultAccess;
    }

    get sep(): string {
        if (!this.isDesktopMode) return "/";
        const desktopAdapter = this.app.vault.adapter as unknown as { path: { sep: string } };
        return desktopAdapter.path.sep;
    }

    messages = {} as Record<string, NoticeWithTimer>;

    logMessage(message: string, key?: string) {
        this.logWrite(message, key);
        if (!key) {
            new Notice(message, 3000);
            return;
        }
        let n: NoticeWithTimer | undefined = undefined;
        if (key in this.messages) {
            n = this.messages[key];
            window.clearTimeout(n.timer);
            if (!n.notice.messageEl.isShown()) {
                delete this.messages[key];
            } else {
                n.notice.setMessage(message);
            }
        }
        if (!n || !(key in this.messages)) {
            n = {
                notice: new Notice(message, 0),
            };
        }
        n.timer = window.setTimeout(() => {
            n?.notice?.hide();
        }, 5000);
        this.messages[key] = n;
    }

    hideMessage(key: string) {
        const n = this.messages[key];
        if (n) {
            window.clearTimeout(n.timer);
            n.notice.hide();
            delete this.messages[key];
        }
    }
    logWrite(_message: string, _key?: string): void {
        // Detailed operational logging is intentionally quiet in production.
    }

    async getFiles(path: string, ignoreList: string[], progress: ProgressFragment) {
        const pathPart = ellipsisMiddle(path);
        progress.note = `Scanning ${pathPart}`;
        const w = await this.app.vault.adapter.list(path);
        progress.total += w.folders.length;
        let files = [...w.files.filter((e) => !ignoreList.some((ee) => e.endsWith(ee)))];
        L1: for (const v of w.folders) {
            for (const ignore of ignoreList) {
                if (v.endsWith(ignore)) {
                    progress.value++;
                    continue L1;
                }
            }
            // files = files.concat([v]);
            files = files.concat(await this.getFiles(v, ignoreList, progress));
            progress.value++;
        }
        return files;
    }

    captureBackupTarget(): BackupTarget {
        const storage = getStorageInstance(getStorageTypeForBackupAccess(this), {
            app: this.app,
            settings: { ...this.settings },
        });
        return { storage, folder: this.backupFolder };
    }

    async openBackupSession(target = this.captureBackupTarget()): Promise<BackupSession> {
        const { storage, folder } = target;
        const path = storage.normalizePath(`${folder}${storage.sep}${InfoFile}`);
        return { target, catalogue: await openBackupCatalogue(storage, path, parseYaml, stringifyYaml) };
    }

    private vaultBackupFolder(target: BackupTarget): string {
        const { storage, folder } = target;
        if (storage.type !== StorageAccessorTypes.EXTERNAL) {
            return storage.normalizePath(folder);
        }
        const adapter = this.app.vault.adapter as { getFullPath?: (path: string) => string };
        const root = adapter.getFullPath?.("");
        if (root === undefined) {
            return folder;
        }
        const sep = storage.sep;
        const prefix = root.endsWith(sep) ? root : root + sep;
        const targetPath = storage.normalizePath(folder);
        const compare = (value: string) => sep === "\\" ? value.toLowerCase() : value;
        if (!compare(targetPath).startsWith(compare(prefix))) {
            return folder;
        }
        return targetPath.slice(prefix.length).split(sep).join("/");
    }

    syncScope(target: BackupTarget) {
        const { settings } = target.storage;
        const ignoredPaths = [
            this.manifest.dir, this.vaultBackupFolder(target), settings.restoreFolder, "node_modules", ".git",
            `${this.app.vault.configDir}/trash`, `${this.app.vault.configDir}/workspace.json`,
            `${this.app.vault.configDir}/workspace-mobile.json`, ".trash",
        ].filter((path): path is string => typeof path === "string" && path !== "");
        return (path: string) => isVaultFilePath(path) &&
            !ignoredPaths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) &&
            (settings.includeHiddenFolder || !path.split("/").some((part) => part.startsWith(".")));
    }

    async scanSyncVault(
        include: (path: string) => boolean,
        report?: (path: string, completed: number, total: number) => void,
        signal?: AbortSignal,
    ) {
        const vault = createSyncVault(this.app, this.vaultAccess);
        const versions = new Map<string, SyncVersion>();
        const allFiles = await this.getAllFiles();
        checkSyncCancellation(signal);
        const files = allFiles.filter(include);
        for (const [completed, path] of files.entries()) {
            checkSyncCancellation(signal);
            report?.(path, completed, files.length);
            const file = await vault.readLocal(path);
            if (file === null) {
                throw new Error(`Local file disappeared during scanning: ${path}`);
            }
            versions.set(path, { digest: await computeDigest(new Uint8Array(file.data)), mtime: file.mtime });
        }
        return versions;
    }

    async sendSyncFiles(
        items: readonly SendItem[],
        session: BackupSession,
        progress?: (note: string) => void,
        signal?: AbortSignal,
        vault = this.vaultAccess,
    ) {
        if (items.length === 0) {
            return { sentCount: 0, oversizedFiles: [] };
        }
        const { storage, folder } = session.target;
        const { catalogue } = session;
        const now = new Date().toISOString().replace(/[.:]/g, "-");
        const runId = `${now}-${crypto.randomUUID()}`;
        await catalogue.verify();
        const worker = createArchiveWorker(archiveWorkerSource, signal);
        if (worker) {
            this.activeArchiveWorkers.add(worker.close);
        }
        try {
            return await executeSend(
                items,
                vault,
                storage,
                () => Promise.resolve(catalogue.toc),
                (index) => `${runId}-sync-${index + 1}.zip`,
                {
                    backupFolder: folder,
                    sep: storage.sep,
                    maxFilesInZip: storage.settings.maxFilesInZip,
                    maxTotalSizeInZip: positiveMebibytes(storage.settings.maxTotalSizeInZip),
                    maxSize: positiveMebibytes(storage.settings.maxSize),
                    serializeYaml: stringifyYaml,
                    publishToc: (toc) => catalogue.publish(toc),
                    throwIfCancelled: () => checkSyncCancellation(signal),
                    compressArchive: worker?.compress,
                },
                progress,
            );
        } finally {
            if (worker) {
                this.activeArchiveWorkers.delete(worker.close);
                worker.close();
            }
        }
    }

    async runPreservingPlan(
        plan: PreservingSyncPlan,
        session: BackupSession,
        onProgress?: (event: PreservingSyncProgress) => void,
        signal?: AbortSignal,
        onPushProgress?: (note: string) => void,
    ) {
        const { target, catalogue } = session;
        const vault = this.vaultAccess;
        return await executePreservingSync(plan, catalogue.toc, {
            ...createSyncVault(this.app, vault),
            readRemote: (path, archive) => readBackupMember(target.storage, target.folder, archive, path),
            push: async (versions) => {
                await this.sendSyncFiles(
                    versions.map(({ path, digest }) => ({ filename: path, expectedDigest: digest })),
                    session,
                    onPushProgress,
                    signal,
                    vault,
                );
            },
            verifyRemote: () => catalogue.verify(),
        }, { onProgress, signal });
    }

    async runExclusiveSync<T>(task: () => Promise<T>): Promise<T> {
        if (this.syncRunning) {
            throw new Error("A sync is already running in this vault.");
        }
        this.syncRunning = true;
        try {
            return await this.runWhileAwake("preserving-sync", task);
        } finally {
            this.syncRunning = false;
        }
    }

    private async applyRemoteDeletionReview(
        candidates: readonly PreservingSyncRemoteDeletion[],
        session: BackupSession,
        signal: AbortSignal,
    ) {
        if (signal.aborted) {
            return undefined;
        }
        const confirmed = await confirmRemoteDeletions(this.ui, candidates);
        if (!confirmed || signal.aborted) {
            return undefined;
        }
        return await this.runExclusiveSync(async () => {
            const target = this.captureBackupTarget();
            return await applyRemoteSyncDeletions(candidates, {
                app: this.app,
                vault: this.vaultAccess,
                includes: this.syncScope(target),
                verifyBackup: async () => {
                    if (syncDestinationKey(target) !== syncDestinationKey(session.target)) {
                        throw new Error("The backup destination changed. Run sync again to review deletions.");
                    }
                    await session.catalogue.verify();
                },
            }, signal);
        });
    }

    private async syncAutomatically() {
        const controller = new AbortController();
        const progress = new ProgressFragment({ title: "Checking files", showInitialNumeric: true });
        progress.indeterminate = true;
        const dialog = new SyncProgressDialog(this.app, {
            title: "Sync via Differential ZIP",
            content: progress.fragment,
            onCancel: () => controller.abort(),
        });
        dialog.open();
        const copies = new Set<string>();
        try {
            await this.runExclusiveSync(async () => {
                const session = await this.openBackupSession();
                const include = this.syncScope(session.target);
                const id = await computeDigest(new TextEncoder().encode(syncDestinationKey(session.target)));
                const baselineKey = `${this.manifest.id}:sync-baseline:${id}`;
                const stored: unknown = this.app.loadLocalStorage(baselineKey);
                const common = new Map<string, string>();
                if (stored !== null && typeof stored === "object" && !Array.isArray(stored)) {
                    for (const [path, digest] of Object.entries(stored)) {
                        if (typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)) {
                            common.set(path, digest);
                        }
                    }
                }
                const local = await this.scanSyncVault(include, (path, completed, total) => {
                    if (completed === 0) {
                        progress.total = total;
                        progress.indeterminate = false;
                    }
                    progress.note = path;
                    progress.value = completed;
                }, controller.signal);
                progress.indeterminate = true;
                progress.note = "";
                const plan = planPreservingSync(local, session.catalogue.toc, common, include);
                const result = await this.runPreservingPlan(plan, session, (event) => {
                    if (event.stage === "complete") {
                        return;
                    }
                    if (event.stage === "pull") {
                        progress.title = "Pull";
                        progress.total = event.total;
                        progress.value = event.completed;
                        progress.indeterminate = false;
                    } else {
                        progress.indeterminate = true;
                        progress.title = preservingSyncProgressTitles[event.stage];
                    }
                    progress.note = event.path ?? "";
                    if (event.stage === "copy") {
                        copies.add(event.path);
                    }
                }, controller.signal, (note) => {
                    progress.title = "Push";
                    progress.note = note;
                });
                for (const [path, digest] of result.common) {
                    common.set(path, digest);
                }
                this.app.saveLocalStorage(baselineKey, Object.fromEntries(common));
                const summary = [`Sync completed. Pulled ${result.pulled.length}, pushed ${result.pushed.length}.`];
                if (result.copies.length > 0) {
                    summary.push(`Conflict copies: ${result.copies.join(", ")}`);
                }
                const review = createSyncDeletionReview(result.held,
                    (candidates, signal) => this.applyRemoteDeletionReview(candidates, session, signal));
                dialog.finish(summary.join("\n"), review);
            });
        } catch (error) {
            const committed = error instanceof PartialSendError ? ` Published ZIP batches: ${error.publishedBatches}.` : "";
            const message = controller.signal.aborted
                ? "Sync stopped. Saved changes can be used on the next run." + committed
                : `Sync failed: ${error instanceof Error ? error.message : String(error)}`;
            const saved = copies.size > 0 ? `\nConflict copies: ${Array.from(copies).join(", ")}` : "";
            dialog.finish(message + saved);
        } finally {
            progress.collapsed = true;
        }
    }

    async loadTOC({ storage, folder }: BackupTarget = { storage: this.backups, folder: this.backupFolder }) {
        let toc = {} as FileInfos;
        const tocFilePath = storage.normalizePath(`${folder}${storage.sep}${InfoFile}`);
        const tocExist = await storage.isFileExists(tocFilePath);
        if (tocExist) {
            this.logWrite(`Loading Backup information`, "proc-index");
            try {
                const tocBin = await storage.readTOC(tocFilePath);
                if (tocBin == null || tocBin === false) {
                    this.logMessage(`LOAD ERROR: Could not read Backup information`, "proc-index");
                    return {};
                }
                const tocStr = new TextDecoder().decode(tocBin);
                toc = parseYaml(tocStr.replace(/^```$/gm, "")) as FileInfos;
                if (toc == null) {
                    this.logMessage(`PARSE ERROR: Could not parse Backup information`, "proc-index");
                    toc = {};
                } else {
                    this.logWrite(`Backup information has been loaded`, "proc-index");
                }
            } catch {
                this.logMessage(`Something went wrong while parsing Backup information`, "proc-index");
                toc = {};
            }
        } else {
            this.logMessage(`Backup information looks missing`, "proc-index");
        }
        return toc;
    }

    async getAllFiles() {
        const ignores = [
            "node_modules",
            ".git",
            this.app.vault.configDir + "/trash",
            this.app.vault.configDir + "/workspace.json",
            this.app.vault.configDir + "/workspace-mobile.json",
        ];
        if (this.settings.includeHiddenFolder) {
            const progress = new ProgressFragment({
                title: "Gathering Files",
                value: 0,
                total: 0,
                onComplete: () => {
                    window.setTimeout(() => {
                        notice.hide();
                    }, 1000);
                },
            });
            const noticeFragment = createFragment();
            const noticeContainer = noticeFragment.createDiv();
            noticeContainer.classList.add("diffzip-progress-notice");
            noticeContainer.appendChild(progress.fragment);
            noticeFragment.appendChild(noticeContainer);
            const notice = new Notice(noticeFragment, 0);
            notice.messageEl.classList.add("diffzip-progress-notice-message");
            return (await this.getFiles("", ignores, progress)).filter((e) => !e.startsWith(".trash/"));
        }
        return this.app.vault.getFiles().map((e) => e.path);
    }

    async createZip(verbosity: boolean, onlyNew = false, skipDeleted: boolean = false) {
        return await this.runWhileAwake("differential-backup", () =>
            this.createZipWithoutWakeLock(verbosity, onlyNew, skipDeleted)
        );
    }

    async createFullBackup() {
        const action = await this.ui.confirmAction({
            title: "Create a full backup?",
            message:
                "This saves every file in the backup scope, including unchanged files that have already been backed up. " +
                "The completed backup becomes the starting point for future differential backups of these files.\n\n" +
                "A full backup can be larger and take longer to save or upload. " +
                "Allow enough time and storage space for it to finish.",
            actions: ["create", "cancel"],
            labels: { create: "Proceed", cancel: "Cancel for now" },
            defaultAction: "cancel",
        }, "create-full-backup");
        if (action !== "create") {
            return;
        }
        return await this.runWhileAwake("full-backup", () =>
            this.createZipWithoutWakeLock(true, false, false, "full")
        );
    }

    private async createZipWithoutWakeLock(
        verbosity: boolean,
        onlyNew: boolean,
        skipDeleted: boolean,
        mode: "differential" | "full" = "differential",
    ) {
        const key = "proc-zip-process-" + Date.now();
        const log = verbosity
            ? (msg: string, key?: string) => this.logWrite(msg, key)
            : (msg: string, key?: string) => this.logMessage(msg, key);
        const full = mode === "full";
        const today = new Date();
        const runId = `${today.toISOString().replace(/[.:]/g, "-")}-${crypto.randomUUID()}`;
        const makeZipName = (batchIndex: number) => `${runId}-${mode}-${batchIndex + 1}.zip`;

        let cancelRequested = false;
        const cancelledError = new Error("Sync cancelled");
        const fragmentOption = {
            total: 0,
            onProgress: () => {},
        } as const;

        const missingFileProgress = new ProgressFragment({
            title: full ? "Preparing Backup" : "Checking for Deleted Files",
            ...fragmentOption,
        });
        const checkingProgress = new ProgressFragment({
            title: "Checking File Contents",
            ...fragmentOption,
        });
        const fileProcessingProgress = new ProgressFragment({
            title: "Compressing Current File",
            formatNumeric: (value, total) => `${humanReadableSize(value)} / ${humanReadableSize(total)}`,
            ...fragmentOption,
        });
        const fileArchivedProgress = new ProgressFragment({
            title: "Files Added to ZIP",
            ...fragmentOption,
        });
        const uploadingProgress = new ProgressFragment({
            title: "Saving ZIP Files",
            formatNumeric: (value, total) => `${humanReadableSize(value)} / ${humanReadableSize(total)}`,
            ...fragmentOption,
        });
        const combinedFragment = new CombinedFragment([
            () => missingFileProgress.reconstructFragment(),
            () => checkingProgress.reconstructFragment(),
            () => fileProcessingProgress.reconstructFragment(),
            () => fileArchivedProgress.reconstructFragment(),
            () => uploadingProgress.reconstructFragment(),
        ]);
        const buildProgressContent = () => combinedFragment.rebuildFragment();

        const progressDialog = new SyncProgressDialog(this.app, {
            title: full ? "Creating Full Backup" : "Creating Differential Backup",
            content: buildProgressContent(),
            onCancel: () => {
                if (cancelRequested) return;
                cancelRequested = true;
                uploadingProgress.note = "Cancelling...";
            },
        });
        progressDialog.open();

        const throwIfCancelled = () => {
            if (cancelRequested) {
                throw cancelledError;
            }
        };

        const finishCancelled = () => {
            missingFileProgress.isCancelled = true;
            checkingProgress.isCancelled = true;
            fileProcessingProgress.isCancelled = true;
            fileArchivedProgress.isCancelled = true;
            uploadingProgress.note = "Cancelled.";
            uploadingProgress.isCancelled = true;
            progressDialog?.finish("Backup cancelled.");
            this.logMessage("Backup cancelled.", key);
        };

        try {
            missingFileProgress.note = "Loading backup catalogue";
            const { target, catalogue } = await this.openBackupSession();
            const { storage, folder } = target;
            missingFileProgress.note = "Listing Vault files";
            const allFiles = await this.getAllFiles();
            missingFileProgress.note = "";
            const toc = catalogue.toc;
            // Detect eligible files and group them within the configured limits.
            const maxTotalSizeInZip = positiveMebibytes(storage.settings.maxTotalSizeInZip);
            const detectGen = detectChangedFiles(
                onlyNew,
                skipDeleted,
                missingFileProgress,
                checkingProgress,
                throwIfCancelled,
                toc,
                allFiles,
                this.vaultAccess,
                this.vaultBackupFolder(target),
                (msg, key) => this.logMessage(msg, key),
                (msg, key) => this.logWrite(msg, key),
                log,
                this.vaultAccess.sep,
                storage.settings,
                today,
                mode,
            );
            const plannedGen = planBatches(detectGen, storage.settings.maxFilesInZip, maxTotalSizeInZip);

            const archiveGen = packBatches(
                plannedGen,
                makeZipName,
                toc,
                today.getTime(),
                throwIfCancelled,
                fileArchivedProgress,
                fileProcessingProgress,
                stringifyYaml,
                full ? runId : undefined,
            );
            const { totalBatches, totalFiles } = await writeBackupBatches(
                archiveGen,
                async ({ zipName, zipData }) => {
                    uploadingProgress.total = zipData.byteLength;
                    uploadingProgress.value = 0;
                    const maxSize = positiveMebibytes(storage.settings.maxSize);
                    const step = maxSize > 0 ? maxSize : zipData.byteLength + 1;
                    let part = zipData.byteLength > step ? 1 : 0;
                    for (const chunk of pieces(zipData, step)) {
                        throwIfCancelled();
                        const suffix = part === 0 ? "" : "." + String(part).padStart(3, "0");
                        const path = storage.normalizePath(`${folder}${storage.sep}${zipName}${suffix}`);
                        if (!(await storage.writeBinary(path, toArrayBuffer(chunk)))) {
                            throw new Error(`Could not save ${zipName}${suffix}.`);
                        }
                        part++;
                        uploadingProgress.value += chunk.byteLength;
                    }
                },
                async (nextToc) => {
                    throwIfCancelled();
                    uploadingProgress.note = "Updating backup catalogue";
                    await catalogue.publish(nextToc);
                },
                full ? "whole-run" : "per-batch",
                ({ batchIndex, fileCount }) => log(`Backup batch ${batchIndex + 1} written (${fileCount} files)`, key),
            );
            if (totalBatches === 0) {
                fileArchivedProgress.isCancelled = true;
                uploadingProgress.isCancelled = true;
                progressDialog.finish(full ? "There are no files in the backup scope." : "No files have been changed.");
                return;
            }
            this.logMessage(
                `${checkingProgress.total} files checked, ${totalFiles} zipped in ${totalBatches} batch(es).`,
                key
            );
            progressDialog.finish("Backup completed.");
        } catch (e) {
            missingFileProgress.note = "";
            if (e === cancelledError) {
                finishCancelled();
                return;
            }
            const reason = e instanceof Error ? e.message : String(e);
            progressDialog.finish(`Backup failed: ${reason}`);
            this.logWrite(reason, key);
        }
    }

    private async isRestoreCatalogueDestination(path: string, { storage, folder }: BackupTarget): Promise<boolean> {
        if (storage.type === StorageAccessorTypes.S3) {
            return false;
        }
        const destination = this.vaultAccess.normalizePath(path);
        const filename = destination.slice(destination.lastIndexOf("/") + 1);
        if (filename.toLowerCase() !== InfoFile) {
            return false;
        }
        // Compare the final destination so a same-named note can be restored elsewhere.
        const catalogue = storage.normalizePath(`${folder}${storage.sep}${InfoFile}`);
        const adapter = this.app.vault.adapter as {
            getFullPath?: (path: string) => string;
            fsPromises?: { realpath(path: string): Promise<string> };
        };
        const external = storage.type === StorageAccessorTypes.EXTERNAL;
        if (typeof adapter.getFullPath !== "function") {
            return !external && destination === catalogue;
        }
        const destinationPath = adapter.getFullPath(destination);
        const cataloguePath = external ? catalogue : adapter.getFullPath(catalogue);
        if (destinationPath === cataloguePath) {
            return true;
        }

        const fs = adapter.fsPromises;
        if (typeof fs?.realpath !== "function") {
            return false;
        }
        const [resolvedDestination, resolvedCatalogue] = await Promise.all([
            fs.realpath(destinationPath).catch(() => undefined),
            fs.realpath(cataloguePath).catch(() => undefined),
        ]);
        return resolvedDestination !== undefined && resolvedDestination === resolvedCatalogue;
    }

    private async skipRestoreCatalogue(path: string, target: BackupTarget): Promise<boolean> {
        if (!(await this.isRestoreCatalogueDestination(path, target))) {
            return false;
        }
        this.logMessage("Skipped the backup catalogue during restore.", "proc-restore-catalogue");
        return true;
    }

    private async excludeRestoreCatalogue(files: readonly string[], prefix: string, target: BackupTarget): Promise<string[]> {
        const restorable: string[] = [];
        for (const file of files) {
            if (!(await this.skipRestoreCatalogue(prefix + file, target))) {
                restorable.push(file);
            }
        }
        return restorable;
    }

    async extractSyncFiles(zipFile: string, files: string[], target?: BackupTarget): Promise<void> {
        await this.extractWithoutWakeLock(zipFile, files, undefined, "", target);
    }

    async extract(zipFile: string, extractFiles: string[]): Promise<void>;
    async extract(zipFile: string, extractFiles: string, restoreAs: string): Promise<void>;
    async extract(zipFile: string, extractFiles: string[], restoreAs: undefined, restorePrefix: string): Promise<void>;
    async extract(
        zipFile: string,
        extractFiles: string | string[],
        restoreAs: string | undefined = undefined,
        restorePrefix: string = ""
    ): Promise<void> {
        const target = this.captureBackupTarget();
        await this.runWhileAwake("archive-restore", async () => {
            let files = extractFiles;
            if (Array.isArray(files)) {
                files = await this.excludeRestoreCatalogue(files, restorePrefix, target);
                if (files.length === 0) {
                    return;
                }
            } else if (await this.skipRestoreCatalogue(restoreAs ?? files, target)) {
                return;
            }
            await this.extractWithoutWakeLock(zipFile, files, restoreAs, restorePrefix, target);
        });
    }

    private async extractWithoutWakeLock(
        zipFile: string,
        extractFiles: string | string[],
        restoreAs: string | undefined,
        restorePrefix: string,
        target = this.captureBackupTarget(),
        expectedDigests?: ReadonlyMap<string, string>,
    ): Promise<void> {
        const hasMultipleSupplied = Array.isArray(extractFiles);
        const restored = [] as string[];

        const extractor = new Extractor(
            (file: fflate.UnzipFile) => {
                if (hasMultipleSupplied) {
                    return extractFiles.indexOf(file.name) !== -1;
                }
                return file.name === extractFiles;
            },
            async (file: string, dat: Uint8Array<ArrayBuffer>) => {
                if (expectedDigests && (await computeDigest(dat)) !== expectedDigests.get(file)) {
                    throw new Error(`The archived content of ${file} does not match the full backup.`);
                }
                const fileName = restoreAs ?? file;
                const restoreTo = hasMultipleSupplied ? `${restorePrefix}${fileName}` : fileName;
                if (await this.vaultAccess.writeBinary(restoreTo, toArrayBuffer(dat))) {
                    restored.push(restoreTo);
                    const files = restored.slice(-5).join("\n");
                    this.logMessage(`${restored.length} files have been restored! \n${files}\n...`, "proc-zip-extract");
                } else {
                    const message = `Creating or overwriting ${file} failed`;
                    this.logMessage(message);
                    throw new Error(message);
                }
            }
        );

        await readBackupArchive(target.storage, target.folder, zipFile, extractor, (path) => {
            this.logMessage(`Processing ${path}...`, "proc-zip-export-processing");
        });
        const expectedRestorePaths = hasMultipleSupplied
            ? extractFiles.map((file) => `${restorePrefix}${file}`)
            : [restoreAs ?? extractFiles];
        const missingRestorePaths = expectedRestorePaths.filter((file) => !restored.includes(file));
        if (missingRestorePaths.length > 0) {
            const preview = missingRestorePaths.slice(0, 5).join(", ");
            const remaining = missingRestorePaths.length - 5;
            const noun = missingRestorePaths.length === 1 ? "file" : "files";
            const message = `The archive did not restore ${missingRestorePaths.length} requested ${noun}: ${preview}${
                remaining > 0 ? `, and ${remaining} more` : ""
            }`;
            this.logMessage(message);
            throw new Error(message);
        }
    }

    async selectAndRestore() {
        const files = await this.loadTOC();
        const filenames = Object.entries(files)
            .sort((a, b) => b[1].mtime - a[1].mtime)
            .map((e) => e[0]);
        if (filenames.length == 0) {
            return;
        }
        const selected = await askSelectString(this.app, "Select file", filenames);
        if (!selected) {
            return;
        }
        const revisions = files[selected].history;
        const d = `\u{2063}`;
        const revisionList = revisions.map((e) => `${e.zipName}${d} (${e.modified})`).reverse();
        const selectedTimestamp = await askSelectString(this.app, "Select file", revisionList);
        if (!selectedTimestamp) {
            return;
        }
        const [filename] = selectedTimestamp.split(d);
        const suffix = filename.replace(".zip", "");
        // No cares about without extension
        const extArr = selected.split(".");
        const ext = extArr.pop();
        const selectedWithoutExt = extArr.join(".");
        const RESTORE_OVERWRITE = "Original place and okay to overwrite";
        const RESTORE_TO_RESTORE_FOLDER = "Under the restore folder";
        const RESTORE_WITH_SUFFIX = "Original place but with ZIP name suffix";
        const restoreMethods = [RESTORE_TO_RESTORE_FOLDER, RESTORE_OVERWRITE, RESTORE_WITH_SUFFIX];
        const howToRestore = await askSelectString(this.app, "Where to restore?", restoreMethods);
        const restoreAs =
            howToRestore == RESTORE_OVERWRITE
                ? selected
                : howToRestore == RESTORE_TO_RESTORE_FOLDER
                  ? this.vaultAccess.normalizePath(`${this.settings.restoreFolder}${this.sep}${selected}`)
                  : howToRestore == RESTORE_WITH_SUFFIX
                    ? `${selectedWithoutExt}-${suffix}.${ext}`
                    : "";
        if (!restoreAs) {
            return;
        }
        await this.extract(filename, selected, restoreAs);
    }

    async pickRevisions(files: FileInfos, prefix = ""): Promise<string> {
        const BACK = "[..]";
        const timestamps = new Set<string>();
        const all = Object.entries(files).filter((e) => e[0].startsWith(prefix));
        for (const f of all) {
            f[1].history.map((e) => e.modified).map((e) => timestamps.add(e));
        }
        const modifiedList = [...timestamps].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).reverse();
        modifiedList.unshift(BACK);
        const selected = await askSelectString(this.app, "Until?", modifiedList);
        if (!selected) {
            return "";
        }
        return selected;
    }
    async selectAndRestoreFolder(filesSrc?: FileInfos, prefix = "") {
        if (!filesSrc) filesSrc = await this.loadTOC();
        const files = JSON.parse(JSON.stringify({ ...filesSrc })) as typeof filesSrc;
        const level = prefix.split("/").filter((e) => !!e).length + 1;
        const filenamesAll = Object.entries(files)
            .sort((a, b) => b[1].mtime - a[1].mtime)
            .map((e) => e[0]);
        const filenamesFiltered = filenamesAll.filter((e) => e.startsWith(prefix));
        const filenamesA = filenamesFiltered
            .map((e) => {
                const paths = e.split("/");
                const name = paths.splice(0, level).join("/");
                if (paths.length == 0 && name) return name;
                return `${name}/`;
            })
            .sort((a, b) => {
                const isDirA = a.endsWith("/");
                const isDirB = b.endsWith("/");
                if (isDirA && !isDirB) return -1;
                if (!isDirA && isDirB) return 1;
                if (isDirA && isDirB) return a.localeCompare(b);
                return 0;
            });

        const filenames = [...new Set(filenamesA)];
        if (filenames.length == 0) {
            return;
        }

        const BACK = "[..]";
        const ALL = "[ALL]";

        filenames.unshift(ALL);
        filenames.unshift(BACK);

        const selected = await askSelectString(this.app, "Select file", filenames);
        if (!selected) {
            return;
        }
        if (selected == BACK) {
            const p = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
            const parent = p.split("/").slice(0, -1).join("/");
            await this.selectAndRestoreFolder(filesSrc, parent);
            return;
        }
        if (selected == ALL) {
            // Collect all files and timings
            const selectedThreshold = await this.pickRevisions(files, prefix);
            if (!selectedThreshold) {
                return;
            }
            if (selectedThreshold == BACK) {
                await this.selectAndRestoreFolder(filesSrc, prefix);
                return;
            }
            const allFiles = Object.entries(files).filter((e) => e[0].startsWith(prefix));
            const maxDate = new Date(selectedThreshold).getTime();
            const fileMap = new Map<string, FileInfo["history"][0]>();
            for (const [key, files] of allFiles) {
                for (const fileInfo of files.history) {
                    //keep only the latest one
                    const fileModified = new Date(fileInfo.modified).getTime();
                    if (fileModified > maxDate) continue;
                    const info = fileMap.get(key);
                    if (!info) {
                        fileMap.set(key, fileInfo);
                    } else {
                        if (new Date(info.modified).getTime() < fileModified) {
                            fileMap.set(key, fileInfo);
                        }
                    }
                }
            }
            const zipMap = new Map<string, string[]>();
            for (const [filename, fileInfo] of fileMap) {
                if (fileInfo.missing) {
                    this.logWrite(`${filename}: is a deletion record. Skipping on non-destructive restoration`);
                    continue;
                }
                const path = fileInfo.zipName;
                const arr = zipMap.get(path) ?? [];
                arr.push(filename);
                zipMap.set(path, arr);
            }
            // const fileMap = new Map<string, string>();
            // for (const [zipName, fileInfo] of zipMap) {
            // 	const path = fileInfo.zipName;
            // 	fileMap.set(path, zipName);
            // }
            const zipList = [...zipMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
            if (zipList.length == 0) {
                this.logMessage(`Nothing to restore`);
                return;
            }
            const filesCount = zipList.reduce((a, b) => a + b[1].length, 0);
            if (
                (await askSelectString(
                    this.app,
                    `Are you sure to restore(Overwrite) ${filesCount} files from ${zipList.length} ZIPs`,
                    ["Y", "N"]
                )) != "Y"
            ) {
                this.logMessage(`Cancelled`);
                return;
            }
            this.logMessage(`Extract ${zipList.length} ZIPs`);
            let i = 0;
            for (const [zipName, files] of zipList) {
                i++;
                this.logMessage(`Extract ${files.length} files from ${zipName} (${i}/${zipList.length})`);
                await this.extract(zipName, files);
            }
            // console.dir(zipMap);

            return;
        }
        if (selected.endsWith("/")) {
            await this.selectAndRestoreFolder(filesSrc, selected);
            return;
        }
        const revisions = files[selected].history;
        const d = `\u{2063}`;
        const revisionList = revisions.map((e) => `${e.zipName}${d} (${e.modified})`).reverse();
        revisionList.unshift(BACK);
        const selectedTimestamp = await askSelectString(this.app, "Select file", revisionList);
        if (!selectedTimestamp) {
            return;
        }
        if (selectedTimestamp == BACK) {
            await this.selectAndRestoreFolder(filesSrc, prefix);
            return;
        }
        const [filename] = selectedTimestamp.split(d);
        const suffix = filename.replace(".zip", "");
        // No cares about without extension
        const extArr = selected.split(".");
        const ext = extArr.pop();
        const selectedWithoutExt = extArr.join(".");
        const RESTORE_OVERWRITE = "Original place and okay to overwrite";
        const RESTORE_TO_RESTORE_FOLDER = "Under the restore folder";
        const RESTORE_WITH_SUFFIX = "Original place but with ZIP name suffix";
        const restoreMethods = [RESTORE_TO_RESTORE_FOLDER, RESTORE_OVERWRITE, RESTORE_WITH_SUFFIX];
        const howToRestore = await askSelectString(this.app, "Where to restore?", restoreMethods);
        const restoreAs =
            howToRestore == RESTORE_OVERWRITE
                ? selected
                : howToRestore == RESTORE_TO_RESTORE_FOLDER
                  ? this.vaultAccess.normalizePath(`${this.settings.restoreFolder}${this.sep}${selected}`)
                  : howToRestore == RESTORE_WITH_SUFFIX
                    ? `${selectedWithoutExt}-${suffix}.${ext}`
                    : "";
        if (!restoreAs) {
            return;
        }
        await this.extract(filename, selected, restoreAs);
    }
    // _debugDialogue?: RestoreDialog;
    async onLayoutReady() {
        // if (this._debugDialogue) {
        // 	this._debugDialogue.close();
        // 	this._debugDialogue = undefined;
        // }
        if (this.settings.startBackupAtLaunch) {
            const onlyNew =
                this.settings.startBackupAtLaunchType == AutoBackupType.ONLY_NEW ||
                this.settings.startBackupAtLaunchType == AutoBackupType.ONLY_NEW_AND_EXISTING;
            const skipDeleted = this.settings.startBackupAtLaunchType == AutoBackupType.ONLY_NEW_AND_EXISTING;
            // Fire and forget, no need to await
            void this.createZip(false, onlyNew, skipDeleted);
        }
    }
    // onunload(): void {
    // 	this._debugDialogue?.close();
    // }

    async restoreFullBackup(id: string, prefix: string) {
        const { target, catalogue } = await this.openBackupSession();
        const filesByZip = planFullRestore(catalogue.toc, id);
        const files = Array.from(filesByZip.values()).flat();
        if (files.length === 0) {
            this.logMessage("The selected full backup could not be found.");
            return;
        }
        const directory = prefix.replace(/\/+$/, "");
        if (files.some((path) => !isVaultFilePath(path)) || (prefix && !isVaultFilePath(directory))) {
            this.logMessage("The backup or restore prefix contains an invalid vault path.");
            return;
        }
        const restorePrefix = directory ? `${directory}/` : "";
        const digests = new Map<string, string>();
        let processFileCount = 0;
        for (const [zipName, paths] of filesByZip) {
            const restorable = await this.excludeRestoreCatalogue(paths, restorePrefix, target);
            if (restorable.length === 0) {
                filesByZip.delete(zipName);
                continue;
            }
            filesByZip.set(zipName, restorable);
            processFileCount += restorable.length;
            for (const path of restorable) {
                const history = catalogue.toc[path].history.find((entry) =>
                    entry.fullBackupId === id && entry.zipName === zipName && !entry.missing
                );
                if (typeof history?.digest !== "string" || !/^[0-9a-f]{64}$/.test(history.digest)) {
                    this.logMessage(`The full backup has an invalid digest for ${path}.`);
                    return;
                }
                digests.set(path, history.digest);
            }
        }
        if (processFileCount === 0) {
            return;
        }
        if (await confirmRestore(this.ui, { processFileCount, filesByZip, deleteMissing: false, deletingFiles: [] })) {
            try {
                await this.runWhileAwake("archive-restore", () =>
                    this.executeVaultRestore(filesByZip, [], restorePrefix, target, digests)
                );
            } catch (error) {
                this.logMessage(`Full backup restore stopped: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    async restoreVault(
        onlyNew = true,
        deleteMissing: boolean = false,
        fileFilter: Record<string, number> | undefined = undefined,
        prefix: string = ""
    ): Promise<void> {
        const target = this.captureBackupTarget();
        const { deletingFiles, processFileCount, zipFileMap } = await this.runWhileAwake("archive-restore", () =>
            this.planVaultRestore(onlyNew, deleteMissing, fileFilter, prefix, target)
        );
        if (processFileCount == 0 && deletingFiles.length == 0) {
            this.logMessage(`Nothing to restore`);
            return;
        }
        if (
            !(await confirmRestore(this.ui, { processFileCount, filesByZip: zipFileMap, deleteMissing, deletingFiles }))
        ) {
            this.logMessage(`Cancelled`);
            return;
        }
        await this.runWhileAwake("archive-restore", () =>
            this.executeVaultRestore(zipFileMap, deletingFiles, prefix, target)
        );
    }

    private async planVaultRestore(
        onlyNew: boolean,
        deleteMissing: boolean,
        fileFilter: Record<string, number> | undefined,
        prefix: string,
        target: BackupTarget
    ) {
        this.logMessage(`Checking backup information...`);
        const files = await this.loadTOC(target);
        // const latestZipMap = new Map<string, string>();
        const zipFileMap = new Map<string, string[]>();
        const thisPluginDir = this.manifest.dir;
        const deletingFiles = [] as string[];
        let processFileCount = 0;
        for (const [filename, fileInfo] of Object.entries(files)) {
            if (fileFilter) {
                const matched = Object.keys(fileFilter)
                    .filter((e) => (e.endsWith("*") ? filename.startsWith(e.slice(0, -1)) : e == filename))
                    .sort((a, b) => b.length - a.length);
                if (matched.length == 0) {
                    this.logWrite(`${filename}: is not matched with supplied filter. Skipping...`);
                    continue;
                }
                const matchedFilter = matched[0];
                // remove history after the filter
                fileInfo.history = fileInfo.history.filter(
                    (e) => new Date(e.modified).getTime() <= fileFilter[matchedFilter]
                );
            }
            if (thisPluginDir && fileInfo.filename.startsWith(thisPluginDir)) {
                this.logWrite(`${filename} is a plugin file. Skipping on vault restoration`);
                continue;
            }
            const history = fileInfo.history;
            if (history.length == 0) {
                this.logWrite(`${filename}: has no history. Skipping...`);
                continue;
            }
            history.sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime());
            const latest = history[0];
            const selectedRevisionMissing = latest.missing === true;
            const zipName = latest.zipName;
            const localFileName = this.vaultAccess.normalizePath(`${prefix}${filename}`);
            if (await this.skipRestoreCatalogue(localFileName, target)) {
                continue;
            }
            const localStat = await this.vaultAccess.stat(localFileName);
            if (localStat) {
                if (selectedRevisionMissing) {
                    if (!deleteMissing) {
                        this.logWrite(`${filename}: is marked as missing, but existing in the vault. Skipping...`);
                    } else {
                        this.logWrite(`${filename}: is marked as missing. It will be deleted...`);
                        deletingFiles.push(localFileName);
                    }
                    continue;
                }
                const content = await this.vaultAccess.readBinary(localFileName);
                if (!content) {
                    this.logWrite(`${filename}: has been failed to read`);
                    continue;
                }
                const localDigest = await computeDigest(new Uint8Array(content));
                if (localDigest == latest?.digest) {
                    this.logWrite(`${filename}: is as same as the backup. Skipping...`);
                    continue;
                }
                const localMtime = localStat.mtime;
                const remoteMtime = new Date(latest.modified).getTime();
                if (onlyNew && localMtime >= remoteMtime) {
                    this.logWrite(`${filename}: Ours is newer than the backup. Skipping...`);
                    continue;
                }
            } else {
                if (selectedRevisionMissing) {
                    this.logWrite(`${filename}: is missing and not found in the vault. Skipping...`);
                    continue;
                }
            }
            this.logWrite(`${filename}: will be restored from ${zipName}`);
            if (!zipFileMap.has(zipName)) {
                zipFileMap.set(zipName, []);
            }
            zipFileMap.get(zipName)?.push(filename);
            processFileCount++;

            // latestZipMap.set(filename, zipName);
        }
        return { deletingFiles, processFileCount, zipFileMap };
    }

    private async executeVaultRestore(
        zipFileMap: ReadonlyMap<string, string[]>,
        deletingFiles: readonly string[],
        prefix: string,
        target: BackupTarget,
        expectedDigests?: ReadonlyMap<string, string>,
    ): Promise<void> {
        for (const [zipName, files] of zipFileMap) {
            this.logMessage(`Extracting ${zipName}...`);
            await this.extractWithoutWakeLock(zipName, files, undefined, prefix, target, expectedDigests);
        }
        for (const filename of deletingFiles) {
            this.logWrite(`${filename}: deleting from the vault...`);
            if (!(await this.vaultAccess.deleteBinary(filename))) {
                throw new Error(`Failed to delete ${filename} from the vault`);
            }
        }
    }
    async onload() {
        this.register(() => {
            for (const stop of this.activeArchiveWorkers) {
                stop();
            }
            void this.operationWakeLock.dispose();
        });
        this.ui = createObsidianUi(this.app);
        await this.loadSettings();
        if ("backupFolder" in this.settings) {
            this.settings.backupFolderMobile = this.settings.backupFolder as string;
            delete this.settings.backupFolder;
        }
        this.app.workspace.onLayoutReady(() => this.onLayoutReady());

        const hasRemoteStorage = () => {
            const storageType = getStorageTypeForBackupAccess(this);
            if (storageType !== StorageAccessorTypes.S3 && storageType !== StorageAccessorTypes.EXTERNAL) {
                new Notice(
                    "Remote storage is not configured. Please enable S3 or Desktop external folder in settings."
                );
                return false;
            }
            return true;
        };
        const openSyncDialog = () => {
            if (hasRemoteStorage()) {
                new SyncRemoteDialog(this.app, this).open();
            }
        };

        this.addCommand({
            id: "a-find-from-backups",
            name: "Restore from Backup",
            callback: async () => {
                await delay(0);
                const d = new RestoreDialog(this.app, this);
                d.open();
            },
        });
        this.addCommand({
            id: "b-create-diff-zip",
            name: "Create Differential Backup",
            callback: async () => {
                await this.createZip(true);
            },
        });
        this.addCommand({
            id: "create-full-backup",
            name: "Take a Full Backup of This Vault",
            callback: async () => {
                await this.createFullBackup();
            },
        });
        this.addCommand({
            id: "check-and-mirror-remote",
            name: "Sync Remote Backup (Review Changes)",
            callback: openSyncDialog,
        });
        this.addCommand({
            id: "sync-remote-keep-both",
            name: "Sync Remote Backup (Keep Both)",
            callback: async () => {
                if (hasRemoteStorage()) {
                    await this.syncAutomatically();
                }
            },
        });

        if (this.settings.showLegacyCommands) {
            this.addCommand({
                id: "find-from-backups-old",
                name: "Legacy: Restore from backups (previous behaviour)",
                callback: async () => {
                    await this.selectAndRestore();
                },
            });

            this.addCommand({
                id: "find-from-backups-dir",
                name: "Legacy: Restore from backups per folder",
                callback: async () => {
                    await this.selectAndRestoreFolder();
                },
            });
            this.addCommand({
                id: "b-create-diff-zip-only-new",
                name: "Legacy: Create Differential Backup Only Newer Files",
                callback: async () => {
                    await this.createZip(true, true);
                },
            });
            this.addCommand({
                id: "b-create-diff-zip-only-new-and-existing",
                name: "Legacy: Create Non-Destructive Differential Backup",
                callback: async () => {
                    await this.createZip(true, false, true);
                },
            });
            this.addCommand({
                id: "b-create-diff-zip-only-new-and-existing-only-new",
                name: "Legacy: Create Non-Destructive Differential Backup Only Newer Files",
                callback: async () => {
                    await this.createZip(true, true, true);
                },
            });

            this.addCommand({
                id: "vault-restore-from-backups-only-new",
                name: "Legacy: Fetch all new files from the backups",
                callback: async () => {
                    await this.restoreVault(true, false);
                },
            });
            this.addCommand({
                id: "vault-restore-from-backups-with-deletion",
                name: "Legacy: ⚠ Restore Vault from backups and delete with deletion",
                callback: async () => {
                    await this.restoreVault(false, true);
                },
            });
            this.addCommand({
                id: "check-and-mirror-remote-legacy",
                name: "Legacy: Selective Sync Remote Backup",
                callback: openSyncDialog,
            });
        }
        this.addSettingTab(new DiffZipSettingTab(this.app, this));
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()) as DiffZipBackupSettings;
    }

    async resetToC() {
        const { storage, folder } = this.captureBackupTarget();
        const path = storage.normalizePath(`${folder}${storage.sep}${InfoFile}`);
        try {
            const current = await storage.readVersionedTOC(path, "raw");
            await storage.writeVersionedTOC(path, encodeCatalogue({}, stringifyYaml), current.revision);
            this.logMessage("Backup information has been reset");
        } catch (error) {
            this.logMessage(`Could not reset backup information: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}
