import { computeDigest } from "./util.ts";
import type { TocMap } from "./SyncPlanner.ts";

export type SyncVersion = {
    digest: string;
    mtime: number;
};

export type PushVersion = SyncVersion & {
    path: string;
};

export type RemoteSyncVersion = SyncVersion & {
    zipName: string;
};

export type PullVersion = RemoteSyncVersion & {
    path: string;
    expectedLocalDigest: string | null;
};

export type ConflictVersion = {
    path: string;
    local: SyncVersion;
    remote: RemoteSyncVersion;
};

export type SameVersion = {
    path: string;
    version: SyncVersion;
};

export type PreservingSyncRemoteDeletion = {
    path: string;
    reason: "remote-deletion";
    expectedLocalDigest: string;
};

export type PreservingSyncHold = PreservingSyncRemoteDeletion | {
    path: string;
    reason: "unavailable" | "missing-from-backup" | "missing-from-vault" | "local-edit" | "no-common-version";
};

export type PreservingSyncPlan = {
    pulls: readonly PullVersion[];
    pushes: readonly PushVersion[];
    conflicts: readonly ConflictVersion[];
    same: readonly SameVersion[];
    holds: readonly PreservingSyncHold[];
};

type PullProgress = { stage: "pull"; path: string; completed: number; total: number };

export type PreservingSyncProgress =
    | { stage: "verify" | "complete"; path?: never }
    | { stage: "read-local" | "read-remote" | "copy" | "push" | "replace"; path: string }
    | PullProgress;

export type PreservingSyncIO = {
    readLocal(path: string): Promise<{ data: ArrayBuffer; mtime: number } | null>;
    readRemote(path: string, zipName: string): Promise<ArrayBuffer>;
    createLocal(path: string, data: ArrayBuffer, mtime: number): Promise<boolean>;
    replaceLocal(path: string, expectedDigest: string | null, data: ArrayBuffer, mtime: number): Promise<void>;
    push(versions: readonly PushVersion[]): Promise<void>;
    verifyRemote(): Promise<void>;
};

export type ExecutePreservingSyncOptions = {
    signal?: AbortSignal;
    onProgress?: (event: PreservingSyncProgress) => void;
};

export type PreservingSyncResult = {
    common: Map<string, string>;
    copies: string[];
    pulled: string[];
    pushed: string[];
    held: PreservingSyncHold[];
};

type RemoteState =
    { kind: "absent" } | { kind: "deleted" } | { kind: "unavailable" } | { kind: "active"; version: RemoteSyncVersion };

function hasRemotePath(remote: TocMap, path: string): boolean {
    return Object.prototype.hasOwnProperty.call(remote, path);
}

function remoteState(remote: TocMap, path: string): RemoteState {
    if (!hasRemotePath(remote, path)) {
        return { kind: "absent" };
    }

    const entry = remote[path];
    if (!entry || typeof entry !== "object") {
        return { kind: "unavailable" };
    }

    const histories = Array.isArray(entry.history) ? entry.history : [];
    const orderedHistory = histories
        .map((history, index) => {
            const processed =
                typeof history.processed === "number" && Number.isFinite(history.processed)
                    ? history.processed
                    : Date.parse(history.modified);
            return { history, index, order: Number.isFinite(processed) ? processed : index };
        })
        .sort((left, right) => right.order - left.order || left.index - right.index);

    if (entry.missing === true || orderedHistory[0]?.history.missing === true) {
        return { kind: "deleted" };
    }

    const topLevelDigest = typeof entry.digest === "string" ? entry.digest : "";
    const source = orderedHistory.find(
        ({ history }) =>
            history.missing !== true &&
            typeof history.zipName === "string" &&
            history.zipName.length > 0 &&
            (!topLevelDigest || !history.digest || history.digest === topLevelDigest)
    );
    const digest = topLevelDigest || source?.history.digest || "";
    const zipName = source?.history.zipName ?? "";
    const historyMtime = source ? Date.parse(source.history.modified) : Number.NaN;
    const mtime = typeof entry.mtime === "number" && Number.isFinite(entry.mtime) ? entry.mtime : historyMtime;

    if (!digest || !zipName || !Number.isFinite(mtime)) {
        return { kind: "unavailable" };
    }

    return { kind: "active", version: { digest, mtime, zipName } };
}

function copyVersion(version: SyncVersion): SyncVersion {
    return { digest: version.digest, mtime: version.mtime };
}

function emptyPlan(): {
    pulls: PullVersion[];
    pushes: PushVersion[];
    conflicts: ConflictVersion[];
    same: SameVersion[];
    holds: PreservingSyncHold[];
} {
    return { pulls: [], pushes: [], conflicts: [], same: [], holds: [] };
}

export function planPreservingSync(
    local: ReadonlyMap<string, SyncVersion>,
    remote: TocMap,
    common: ReadonlyMap<string, string>,
    include?: (path: string) => boolean
): PreservingSyncPlan {
    const plan = emptyPlan();
    const paths = new Set<string>([...local.keys(), ...Object.keys(remote), ...common.keys()]);

    for (const path of [...paths].sort((left, right) => left.localeCompare(right))) {
        if (include && !include(path)) {
            continue;
        }

        const localVersion = local.get(path);
        const state = remoteState(remote, path);
        const wasSeen = common.has(path);
        const commonDigest = common.get(path);

        if (state.kind === "deleted") {
            if (!localVersion) {
                continue;
            }
            if (localVersion.digest === commonDigest) {
                plan.holds.push({ path, reason: "remote-deletion", expectedLocalDigest: localVersion.digest });
            } else {
                plan.holds.push({ path, reason: commonDigest === undefined ? "no-common-version" : "local-edit" });
            }
            continue;
        }

        if (state.kind === "unavailable") {
            plan.holds.push({ path, reason: "unavailable" });
            continue;
        }

        if (state.kind === "absent") {
            if (wasSeen) {
                plan.holds.push({ path, reason: "missing-from-backup" });
            } else if (localVersion) {
                plan.pushes.push({ path, ...copyVersion(localVersion) });
            }
            continue;
        }

        if (wasSeen && !localVersion) {
            plan.holds.push({ path, reason: "missing-from-vault" });
            continue;
        }

        if (!localVersion) {
            plan.pulls.push({
                path,
                expectedLocalDigest: null,
                ...state.version,
            });
            continue;
        }

        if (localVersion.digest === state.version.digest) {
            plan.same.push({ path, version: copyVersion(localVersion) });
            continue;
        }

        if (!commonDigest) {
            plan.conflicts.push({
                path,
                local: copyVersion(localVersion),
                remote: { ...state.version },
            });
            continue;
        }

        if (localVersion.digest === commonDigest) {
            plan.pulls.push({
                path,
                expectedLocalDigest: localVersion.digest,
                ...state.version,
            });
        } else if (state.version.digest === commonDigest) {
            plan.pushes.push({ path, ...copyVersion(localVersion) });
        } else {
            plan.conflicts.push({
                path,
                local: copyVersion(localVersion),
                remote: { ...state.version },
            });
        }
    }

    return plan;
}

export function planKeepBoth(
    local: ReadonlyMap<string, SyncVersion>,
    remote: TocMap,
    paths: readonly string[]
): PreservingSyncPlan {
    const plan = emptyPlan();
    const selected = new Set<string>();

    for (const path of paths) {
        if (selected.has(path)) {
            continue;
        }
        selected.add(path);

        const localVersion = local.get(path);
        const state = remoteState(remote, path);
        if (state.kind === "deleted") {
            plan.holds.push({ path, reason: "no-common-version" });
        } else if (state.kind !== "active" || !localVersion) {
            plan.holds.push({ path, reason: "unavailable" });
        } else if (localVersion.digest === state.version.digest) {
            plan.same.push({ path, version: copyVersion(localVersion) });
        } else {
            plan.conflicts.push({
                path,
                local: copyVersion(localVersion),
                remote: { ...state.version },
            });
        }
    }

    return plan;
}

function abortIfNeeded(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new Error("Preserving sync was cancelled");
    }
}

function emitProgress(
    options: ExecutePreservingSyncOptions | undefined,
    event: PreservingSyncProgress,
): void {
    options?.onProgress?.(event);
}

function staleLocalError(path: string): Error {
    return new Error(`Local file changed since the sync preview: ${path}`);
}

async function digestBuffer(data: ArrayBuffer): Promise<string> {
    return await computeDigest(new Uint8Array(data));
}

function cloneBuffer(data: ArrayBuffer): ArrayBuffer {
    return data.slice(0);
}

function conflictCopyPath(path: string, mtime: number, digestSuffix?: string): string {
    const date = new Date(mtime);
    if (!Number.isFinite(mtime) || Number.isNaN(date.getTime())) {
        throw new Error(`Cannot name a conflict copy with an invalid modification time: ${path}`);
    }

    const slash = path.lastIndexOf("/");
    const directory = path.slice(0, slash + 1);
    const filename = path.slice(slash + 1);
    const extensionStart = filename.lastIndexOf(".");
    const splitAt = extensionStart > 0 ? extensionStart : filename.length;
    const basename = filename.slice(0, splitAt);
    const extension = filename.slice(splitAt);
    const suffix = digestSuffix ? ` ${digestSuffix}` : "";
    const dateText = date.toISOString().slice(0, 10);
    return `${directory}${basename} (conflict ${dateText}${suffix})${extension}`;
}

async function chooseConflictCopy(
    path: string,
    version: SyncVersion,
    data: ArrayBuffer,
    remote: TocMap,
    io: PreservingSyncIO,
    options?: ExecutePreservingSyncOptions
): Promise<{ path: string; needsPush: boolean }> {
    const shortDigest = version.digest.slice(0, 8);
    const candidates = [
        ...new Set([
            conflictCopyPath(path, version.mtime),
            conflictCopyPath(path, version.mtime, shortDigest),
            conflictCopyPath(path, version.mtime, version.digest),
        ]),
    ];

    for (const candidate of candidates) {
        abortIfNeeded(options?.signal);
        const state = remoteState(remote, candidate);
        const existing = await io.readLocal(candidate);
        let existingDigest: string | undefined;
        if (existing) {
            existingDigest = await digestBuffer(existing.data);
        }

        if (existingDigest !== undefined && existingDigest !== version.digest) {
            continue;
        }
        if (state.kind === "active" && state.version.digest !== version.digest) {
            continue;
        }
        if (state.kind !== "absent" && !(state.kind === "active" && state.version.digest === version.digest)) {
            continue;
        }

        const alreadyRemote = state.kind === "active";
        if (alreadyRemote && state.kind === "active") {
            await readVerifiedRemote(candidate, state.version, io, options);
        }

        if (existing) {
            emitProgress(options, { stage: "copy", path: candidate });
            return { path: candidate, needsPush: !alreadyRemote };
        }

        const created = await io.createLocal(candidate, cloneBuffer(data), version.mtime);
        if (!created) {
            const raced = await io.readLocal(candidate);
            if (!raced || await digestBuffer(raced.data) !== version.digest) {
                continue;
            }
            emitProgress(options, { stage: "copy", path: candidate });
            return { path: candidate, needsPush: !alreadyRemote };
        }

        const createdFile = await io.readLocal(candidate);
        if (!createdFile || (await digestBuffer(createdFile.data)) !== version.digest) {
            throw new Error("Conflict copy could not be verified after creation: " + candidate);
        }
        emitProgress(options, { stage: "copy", path: candidate });
        return { path: candidate, needsPush: !alreadyRemote };
    }

    throw new Error("Could not allocate a conflict copy path for " + path);
}
function assertPlannedRemote(remote: TocMap, path: string, expected: RemoteSyncVersion): void {
    const state = remoteState(remote, path);
    if (
        state.kind !== "active" ||
        state.version.digest !== expected.digest ||
        state.version.zipName !== expected.zipName
    ) {
        throw new Error(`Remote file changed since the sync preview: ${path}`);
    }
}

async function readVerifiedRemote(
    path: string,
    version: RemoteSyncVersion,
    io: PreservingSyncIO,
    options?: ExecutePreservingSyncOptions,
    progress?: PullProgress,
): Promise<ArrayBuffer> {
    abortIfNeeded(options?.signal);
    await io.verifyRemote();
    emitProgress(options, progress ?? { stage: "read-remote", path });
    const data = await io.readRemote(path, version.zipName);
    if ((await digestBuffer(data)) !== version.digest) {
        throw new Error("Remote file failed digest verification: " + path);
    }
    await io.verifyRemote();
    return data;
}

async function verifyRemoteContent(
    path: string,
    version: RemoteSyncVersion,
    io: PreservingSyncIO,
    options?: ExecutePreservingSyncOptions
): Promise<void> {
    await readVerifiedRemote(path, version, io, options);
}

async function assertCurrentLocal(io: PreservingSyncIO, path: string, expectedDigest: string): Promise<ArrayBuffer> {
    const current = await io.readLocal(path);
    if (!current || (await digestBuffer(current.data)) !== expectedDigest) {
        throw staleLocalError(path);
    }
    return current.data;
}

type PreparedConflictCopy = {
    originalPath: string;
    copy: PushVersion;
    needsPush: boolean;
};

async function validateAndPull(
    plan: Pick<PreservingSyncPlan, "same" | "pushes" | "pulls" | "conflicts">,
    remote: TocMap,
    io: PreservingSyncIO,
    options?: ExecutePreservingSyncOptions
): Promise<{ common: Map<string, string>; pulled: string[] }> {
    const localRequirements = new Map<string, string | null>();
    const requireLocal = (path: string, digest: string | null) => {
        if (localRequirements.has(path) && localRequirements.get(path) !== digest) {
            throw new Error("Sync plan contains conflicting local snapshots for " + path);
        }
        localRequirements.set(path, digest);
    };

    for (const item of plan.same) {
        requireLocal(item.path, item.version.digest);
    }
    for (const item of plan.pushes) {
        requireLocal(item.path, item.digest);
    }
    for (const item of plan.pulls) {
        requireLocal(item.path, item.expectedLocalDigest);
    }
    for (const item of plan.conflicts) {
        requireLocal(item.path, item.local.digest);
    }

    abortIfNeeded(options?.signal);
    emitProgress(options, { stage: "verify" });
    await io.verifyRemote();

    for (const [path, expectedDigest] of localRequirements) {
        abortIfNeeded(options?.signal);
        emitProgress(options, { stage: "read-local", path });
        const current = await io.readLocal(path);
        if (expectedDigest === null) {
            if (current !== null) {
                throw staleLocalError(path);
            }
        } else if (!current || (await digestBuffer(current.data)) !== expectedDigest) {
            throw staleLocalError(path);
        }
    }

    for (const item of plan.same) {
        const state = remoteState(remote, item.path);
        if (state.kind !== "active" || state.version.digest !== item.version.digest) {
            throw new Error("Remote file changed since the sync preview: " + item.path);
        }
    }
    await io.verifyRemote();

    const common = new Map<string, string>();
    for (const item of plan.same) {
        common.set(item.path, item.version.digest);
    }

    const pulled: string[] = [];
    for (const item of plan.pulls) {
        abortIfNeeded(options?.signal);
        assertPlannedRemote(remote, item.path, item);
        const progress = { stage: "pull", path: item.path, total: plan.pulls.length } as const;
        const data = await readVerifiedRemote(item.path, item, io, options, { ...progress, completed: pulled.length });

        if (item.expectedLocalDigest === null) {
            const current = await io.readLocal(item.path);
            if (current !== null) {
                throw staleLocalError(item.path);
            }
            const created = await io.createLocal(item.path, cloneBuffer(data), item.mtime);
            if (!created) {
                throw staleLocalError(item.path);
            }
        } else {
            await assertCurrentLocal(io, item.path, item.expectedLocalDigest);
            await io.replaceLocal(item.path, item.expectedLocalDigest, cloneBuffer(data), item.mtime);
        }
        const saved = await io.readLocal(item.path);
        if (!saved || (await digestBuffer(saved.data)) !== item.digest) {
            throw new Error("Pulled file could not be verified after writing: " + item.path);
        }
        pulled.push(item.path);
        common.set(item.path, item.digest);
        emitProgress(options, { ...progress, completed: pulled.length });
    }

    return { common, pulled };
}

async function prepareCopiesAndPush(
    plan: Pick<PreservingSyncPlan, "pushes" | "conflicts">,
    remote: TocMap,
    io: PreservingSyncIO,
    options: ExecutePreservingSyncOptions | undefined,
    common: Map<string, string>
): Promise<{
    conflictCopies: PreparedConflictCopy[];
    copyPaths: string[];
    pushVersions: PushVersion[];
    pushed: string[];
}> {
    const conflictCopies: PreparedConflictCopy[] = [];
    const copyPaths: string[] = [];
    const copyPathSet = new Set<string>();
    for (const item of plan.conflicts) {
        abortIfNeeded(options?.signal);
        assertPlannedRemote(remote, item.path, item.remote);
        await verifyRemoteContent(item.path, item.remote, io, options);

        const localData = await assertCurrentLocal(io, item.path, item.local.digest);
        const copy = await chooseConflictCopy(item.path, item.local, localData, remote, io, options);
        if (!copyPathSet.has(copy.path)) {
            copyPathSet.add(copy.path);
            copyPaths.push(copy.path);
        }
        conflictCopies.push({
            originalPath: item.path,
            copy: { path: copy.path, ...copyVersion(item.local) },
            needsPush: copy.needsPush,
        });
    }

    const pushByPath = new Map<string, PushVersion>();
    for (const version of plan.pushes) {
        pushByPath.set(version.path, { ...version });
    }
    for (const copy of conflictCopies) {
        if (!copy.needsPush) {
            continue;
        }
        const previous = pushByPath.get(copy.copy.path);
        if (previous && previous.digest !== copy.copy.digest) {
            throw new Error("Sync plan contains conflicting push versions for " + copy.copy.path);
        }
        pushByPath.set(copy.copy.path, copy.copy);
    }

    const pushVersions = [...pushByPath.values()].sort((left, right) => left.path.localeCompare(right.path));
    const pushed: string[] = [];
    if (pushVersions.length > 0) {
        await io.verifyRemote();
        for (const version of pushVersions) {
            abortIfNeeded(options?.signal);
            emitProgress(options, { stage: "push", path: version.path });
            await assertCurrentLocal(io, version.path, version.digest);
        }
        await io.push(pushVersions);
        await io.verifyRemote();
        pushed.push(...pushVersions.map((version) => version.path));
        for (const version of pushVersions) {
            common.set(version.path, version.digest);
        }
    }

    for (const copy of conflictCopies) {
        if (!copy.needsPush) {
            common.set(copy.copy.path, copy.copy.digest);
        }
    }

    return { conflictCopies, copyPaths, pushVersions, pushed };
}

async function verifyCopiesAndReplaceOriginals(
    conflicts: readonly ConflictVersion[],
    conflictCopies: readonly PreparedConflictCopy[],
    remote: TocMap,
    io: PreservingSyncIO,
    options: ExecutePreservingSyncOptions | undefined,
    common: Map<string, string>
): Promise<void> {
    for (const item of conflicts) {
        abortIfNeeded(options?.signal);
        assertPlannedRemote(remote, item.path, item.remote);
        const data = await readVerifiedRemote(item.path, item.remote, io, options);

        const copyPath = conflictCopies.find((copy) => copy.originalPath === item.path)?.copy.path;
        if (!copyPath) {
            throw new Error("Conflict copy was not prepared for " + item.path);
        }
        await assertCurrentLocal(io, copyPath, item.local.digest);
        await assertCurrentLocal(io, item.path, item.local.digest);
        await io.verifyRemote();
        emitProgress(options, { stage: "replace", path: item.path });
        await io.replaceLocal(item.path, item.local.digest, cloneBuffer(data), item.remote.mtime);
        const saved = await io.readLocal(item.path);
        if (!saved || (await digestBuffer(saved.data)) !== item.remote.digest) {
            throw new Error("Conflict replacement could not be verified after writing: " + item.path);
        }
        common.set(item.path, item.remote.digest);
    }
}

export async function executePreservingSync(
    plan: PreservingSyncPlan,
    remote: TocMap,
    io: PreservingSyncIO,
    options?: ExecutePreservingSyncOptions
): Promise<PreservingSyncResult> {
    const { common, pulled } = await validateAndPull(plan, remote, io, options);
    const { conflictCopies, copyPaths, pushVersions, pushed } = await prepareCopiesAndPush(
        plan,
        remote,
        io,
        options,
        common
    );
    await verifyCopiesAndReplaceOriginals(plan.conflicts, conflictCopies, remote, io, options, common);

    for (const version of pushVersions) {
        await assertCurrentLocal(io, version.path, version.digest);
    }
    await io.verifyRemote();
    abortIfNeeded(options?.signal);
    emitProgress(options, { stage: "complete" });
    return {
        common,
        copies: copyPaths,
        pulled,
        pushed,
        held: plan.holds.map((item) => ({ ...item })),
    };
}
