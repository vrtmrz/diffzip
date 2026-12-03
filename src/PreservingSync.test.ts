import { computeDigest } from "./util.ts";
import type { TocMap } from "./SyncPlanner.ts";
import {
    executePreservingSync,
    planKeepBoth,
    planPreservingSync,
    type PreservingSyncIO,
    type PushVersion,
    type SyncVersion,
} from "./PreservingSync.ts";

declare const Deno: {
    test: (name: string, fn: () => void | Promise<void>) => void;
};

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) {
        throw new Error(message);
    }
}

function assertEquals<T>(actual: T, expected: T, message: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${message}\nactual=${JSON.stringify(actual)}\nexpected=${JSON.stringify(expected)}`);
    }
}

async function digestText(text: string): Promise<string> {
    return await computeDigest(new TextEncoder().encode(text));
}

function bufferOf(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function textOf(data: ArrayBuffer): string {
    return new TextDecoder().decode(data);
}

function version(digest: string, mtime = 1000): SyncVersion {
    return { digest, mtime };
}

class MemorySyncIO implements PreservingSyncIO {
    readonly local = new Map<string, { data: ArrayBuffer; mtime: number }>();
    readonly remoteBodies = new Map<string, Map<string, ArrayBuffer>>();
    readonly remote: TocMap;
    readonly pushes: PushVersion[][] = [];
    revision = 0;
    expectedRevision = 0;
    failAfterPublishOnce = false;
    staleAfterRemoteReadOnce = false;
    changeLocalAfterRemoteReadOnce: string | undefined;
    zipCounter = 0;

    constructor(remote: TocMap = {}) {
        this.remote = remote;
    }

    addLocal(path: string, text: string, mtime = 1000): void {
        this.local.set(path, { data: bufferOf(text), mtime });
    }

    async seedRemote(path: string, text: string, mtime = 1000, zipName = `seed-${path}.zip`): Promise<void> {
        await this.storeRemote(path, bufferOf(text), mtime, zipName, false);
    }

    async storeRemote(
        path: string,
        data: ArrayBuffer,
        mtime: number,
        zipName: string,
        advanceRevision: boolean
    ): Promise<void> {
        const digest = await computeDigest(new Uint8Array(data));
        const existing = this.remote[path];
        const processed = advanceRevision ? Date.now() + this.revision + 1 : undefined;
        const history = [
            ...(existing?.history ?? []),
            {
                zipName,
                modified: new Date(mtime).toISOString(),
                ...(processed === undefined ? {} : { processed }),
                digest,
            },
        ];
        this.remote[path] = {
            filename: path,
            digest,
            history,
            mtime,
            processed,
            missing: false,
        };
        const zipBody = this.remoteBodies.get(zipName) ?? new Map<string, ArrayBuffer>();
        zipBody.set(path, data.slice(0));
        this.remoteBodies.set(zipName, zipBody);
        if (advanceRevision) {
            this.revision++;
            this.expectedRevision = this.revision;
        }
    }

    async readLocal(path: string): Promise<{ data: ArrayBuffer; mtime: number } | null> {
        const file = this.local.get(path);
        return file ? { data: file.data.slice(0), mtime: file.mtime } : null;
    }

    async readRemote(path: string, zipName: string): Promise<ArrayBuffer> {
        const data = this.remoteBodies.get(zipName)?.get(path);
        if (!data) {
            throw new Error(`Remote body is missing: ${path} from ${zipName}`);
        }
        if (this.staleAfterRemoteReadOnce) {
            this.staleAfterRemoteReadOnce = false;
            this.makeRemoteStale();
        }
        if (this.changeLocalAfterRemoteReadOnce === path) {
            this.changeLocalAfterRemoteReadOnce = undefined;
            const existing = this.local.get(path);
            this.local.set(path, { data: bufferOf("changed-local-copy"), mtime: existing?.mtime ?? 0 });
        }
        return data.slice(0);
    }

    async createLocal(path: string, data: ArrayBuffer, mtime: number): Promise<boolean> {
        if (this.local.has(path)) {
            return false;
        }
        this.local.set(path, { data: data.slice(0), mtime });
        return true;
    }

    async replaceLocal(path: string, expectedDigest: string | null, data: ArrayBuffer, mtime: number): Promise<void> {
        const existing = this.local.get(path);
        if (expectedDigest === null) {
            if (existing) {
                throw new Error(`Unexpected file while creating ${path}`);
            }
        } else if (!existing || (await computeDigest(new Uint8Array(existing.data))) !== expectedDigest) {
            throw new Error(`Stale local file: ${path}`);
        }
        this.local.set(path, { data: data.slice(0), mtime });
    }

    async push(versions: readonly PushVersion[]): Promise<void> {
        this.pushes.push(versions.map((item) => ({ ...item })));
        const zipName = `sync-${++this.zipCounter}.zip`;
        for (const version of versions) {
            const current = this.local.get(version.path);
            if (!current || (await computeDigest(new Uint8Array(current.data))) !== version.digest) {
                throw new Error(`Push digest changed: ${version.path}`);
            }
            await this.storeRemote(version.path, current.data, version.mtime, zipName, true);
        }
        if (this.failAfterPublishOnce) {
            this.failAfterPublishOnce = false;
            throw new Error("Simulated failure after conditional publish");
        }
    }

    async verifyRemote(): Promise<void> {
        if (this.revision !== this.expectedRevision) {
            throw new Error("Remote catalogue changed outside this sync run");
        }
    }

    corruptRemote(path: string, zipName: string, text: string): void {
        const body = this.remoteBodies.get(zipName);
        assert(body, `Missing ZIP for ${path}`);
        body.set(path, bufferOf(text));
    }

    makeRemoteStale(): void {
        this.revision++;
    }
}

async function scanLocal(io: MemorySyncIO): Promise<Map<string, SyncVersion>> {
    const result = new Map<string, SyncVersion>();
    for (const [path, file] of io.local) {
        result.set(path, {
            digest: await computeDigest(new Uint8Array(file.data)),
            mtime: file.mtime,
        });
    }
    return result;
}

Deno.test("planner follows hashes in both directions despite divergent mtimes", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("pull.md", "remote-new", 10);
    await io.seedRemote("push.md", "common", 9000);
    await io.seedRemote("same.md", "same", 9000);
    await io.seedRemote("diverged.md", "remote-new", 9000);
    await io.seedRemote("remote-only.md", "remote-only", 100);

    const local = new Map<string, SyncVersion>([
        ["pull.md", version(await digestText("common"), 9000)],
        ["push.md", version(await digestText("local-new"), 10)],
        ["same.md", version(await digestText("same"), 10)],
        ["diverged.md", version(await digestText("local-new"), 10)],
        ["local-only.md", version(await digestText("local-only"), 10)],
    ]);
    const common = new Map([
        ["pull.md", await digestText("common")],
        ["push.md", await digestText("common")],
        ["same.md", await digestText("same")],
        ["diverged.md", await digestText("common")],
    ]);

    const plan = planPreservingSync(local, io.remote, common);
    assertEquals(
        plan.pulls.map((item) => item.path),
        ["pull.md", "remote-only.md"],
        "Remote changes should be pulled by digest"
    );
    assertEquals(
        plan.pushes.map((item) => item.path),
        ["local-only.md", "push.md"],
        "Local changes should be pushed by digest"
    );
    assertEquals(
        plan.same.map((item) => item.path),
        ["same.md"],
        "Equal content is the baseline even when mtimes differ"
    );
    assertEquals(
        plan.conflicts.map((item) => item.path),
        ["diverged.md"],
        "Two changed heads should be preserved as a conflict"
    );
});

Deno.test("planner holds confirmed deletions and transmits new one-sided files", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("remote-deleted.md", "old-remote");
    io.remote["remote-deleted.md"].missing = true;
    io.remote["remote-deleted.md"].digest = "";
    io.remote["remote-deleted.md"].history.push({
        zipName: "tombstone.zip",
        modified: new Date(2000).toISOString(),
        missing: true,
        digest: "",
    });
    await io.seedRemote("seen-remote.md", "current");
    await io.seedRemote("new-remote.md", "remote-new");
    for (const path of ["edited-here.md", "unverified.md", "already-deleted.md"]) {
        io.remote[path] = { ...io.remote["remote-deleted.md"], filename: path };
    }
    io.remote["unavailable.md"] = { filename: "unavailable.md", digest: "", mtime: 0, history: [] };

    const matchedDigest = await digestText("old-remote");
    const local = new Map<string, SyncVersion>([
        ["remote-deleted.md", version(matchedDigest)],
        ["edited-here.md", version(await digestText("local edit"))],
        ["unverified.md", version(matchedDigest)],
        ["new-local.md", version(await digestText("local-new"))],
        ["seen-local.md", version(await digestText("local-content"))],
    ]);
    const common = new Map([
        ["remote-deleted.md", matchedDigest],
        ["edited-here.md", matchedDigest],
        ["seen-remote.md", await digestText("previous")],
        ["seen-local.md", await digestText("previous")],
        ["absent-everywhere.md", await digestText("previous")],
    ]);

    const plan = planPreservingSync(local, io.remote, common);
    assertEquals(plan.holds, [
        { path: "absent-everywhere.md", reason: "missing-from-backup" },
        { path: "edited-here.md", reason: "local-edit" },
        { path: "remote-deleted.md", reason: "remote-deletion", expectedLocalDigest: matchedDigest },
        { path: "seen-local.md", reason: "missing-from-backup" },
        { path: "seen-remote.md", reason: "missing-from-vault" },
        { path: "unavailable.md", reason: "unavailable" },
        { path: "unverified.md", reason: "no-common-version" },
    ], "Only explicit remote deletions of matching local files are eligible for application");
    assertEquals(
        plan.pushes.map((item) => item.path),
        ["new-local.md"],
        "A new local-only file should be transmitted"
    );
    assertEquals(
        plan.pulls.map((item) => item.path),
        ["new-remote.md"],
        "A new remote-only file should be transmitted"
    );
});

Deno.test("manual keep-both uses only selected preview paths", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("selected.md", "remote");
    await io.seedRemote("unselected.md", "remote-other");
    const local = new Map<string, SyncVersion>([
        ["selected.md", version(await digestText("local"))],
        ["unselected.md", version(await digestText("local-other"))],
    ]);

    const plan = planKeepBoth(local, io.remote, ["selected.md", "selected.md"]);
    assertEquals(
        plan.conflicts.map((item) => item.path),
        ["selected.md"],
        "Only unique selected paths should be planned"
    );
    assertEquals(plan.pulls.length, 0, "Manual keep-both should not pull unselected files");
    assertEquals(plan.pushes.length, 0, "Manual keep-both should not push unselected files");
});

Deno.test("executor applies valid pulls before pushes while holding deletion paths", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("download.md", "remote-content", 4321);
    await io.seedRemote("deleted.md", "old-content");
    io.remote["deleted.md"].missing = true;
    io.remote["deleted.md"].digest = "";
    io.remote["deleted.md"].history.push({
        zipName: "deleted-tombstone.zip",
        modified: new Date(5000).toISOString(),
        missing: true,
        digest: "",
    });
    io.addLocal("upload.md", "local-content", 1234);
    io.addLocal("deleted.md", "old-local", 1000);

    const plan = planPreservingSync(await scanLocal(io), io.remote, new Map());
    const events: string[] = [];
    const result = await executePreservingSync(plan, io.remote, io, {
        onProgress: ({ stage, completed, total }) => events.push(`${stage}:${completed}/${total}`),
    });

    assertEquals(
        textOf(io.local.get("download.md")!.data),
        "remote-content",
        "Remote-only content should be created locally"
    );
    assertEquals(
        io.remote["upload.md"].digest,
        await digestText("local-content"),
        "Local-only content should be pushed"
    );
    assertEquals(result.pulled, ["download.md"], "Pull result should name the local write");
    assertEquals(result.pushed, ["upload.md"], "Push result should name the published path");
    assertEquals(result.held, [{ path: "deleted.md", reason: "no-common-version" }], "A tombstone without a common version should remain held");
    assertEquals(
        [...result.common.keys()].sort(),
        ["download.md", "upload.md"],
        "Only converged paths advance the common hashes"
    );
    assertEquals(
        events.filter((event) => event.startsWith("pull:")),
        ["pull:0/1", "pull:1/1"],
        "Pull progress should advance from zero to the verified file count"
    );
    assert(
        events.indexOf("pull:1/1") < events.indexOf("push:0/1"),
        "Ordinary pulls should complete before pushes"
    );
    assertEquals(events.at(-1), "verify-published:1/1", "The final check should finish after publication");
    assert(events.includes("verify-push:1/1"), "Pre-push verification should count all files");
});

Deno.test("a failed pull stops before any push", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("download.md", "remote-content", 4321);
    io.addLocal("upload.md", "local-content", 1234);
    const zipName = io.remote["download.md"].history[0].zipName;
    io.corruptRemote("download.md", zipName, "corrupt-content");
    const plan = planPreservingSync(await scanLocal(io), io.remote, new Map());

    const completed: number[] = [];
    await assertRejects(
        () => executePreservingSync(plan, io.remote, io, {
            onProgress: (event) => {
                if (event.stage === "pull") completed.push(event.completed);
            },
        }),
        "Corrupt pull bytes should fail before publication"
    );
    assertEquals(completed, [0], "A failed pull should not advance the count");
    assertEquals(io.pushes.length, 0, "Push phase must not start after a pull failure");
    assertEquals(io.remote["upload.md"], undefined, "Failed pull must leave unrelated local-only content unpublished");
});

Deno.test("executor preserves a conflict copy across publish failure and retry", async () => {
    const io = new MemorySyncIO();
    const localMtime = Date.parse("2024-05-06T19:45:00.000Z");
    await io.seedRemote("note.md", "remote-version", Date.parse("2024-05-06T18:00:00.000Z"));
    io.addLocal("note.md", "local-version", localMtime);
    io.addLocal("note (conflict 2024-05-06).md", "occupied", 2000);
    io.failAfterPublishOnce = true;

    const localDigest = await digestText("local-version");
    const conflictCopy = `note (conflict 2024-05-06 ${localDigest.slice(0, 8)}).md`;
    const common = new Map([
        ["note.md", await digestText("previous")],
        ["note (conflict 2024-05-06).md", await digestText("occupied")],
    ]);
    const firstPlan = planPreservingSync(await scanLocal(io), io.remote, common);
    await assertRejects(
        () => executePreservingSync(firstPlan, io.remote, io),
        "First publish should report its simulated post-publication failure"
    );

    assertEquals(
        textOf(io.local.get("note.md")!.data),
        "local-version",
        "Original should not be replaced before copy publication succeeds"
    );
    assertEquals(
        textOf(io.local.get(conflictCopy)!.data),
        "local-version",
        "Collision fallback should preserve the local version"
    );
    assertEquals(io.remote[conflictCopy].digest, localDigest, "Copy publication can have succeeded before the failure");
    assertEquals(io.pushes.length, 1, "First run should attempt one copy publication");

    const copyZip = io.remote[conflictCopy].history.at(-1)!.zipName;
    io.corruptRemote(conflictCopy, copyZip, "corrupt-copy");
    const corruptRetryPlan = planPreservingSync(await scanLocal(io), io.remote, common);
    await assertRejects(
        () => executePreservingSync(corruptRetryPlan, io.remote, io),
        "A reused remote copy must be read and verified before replacing the original"
    );
    assertEquals(
        textOf(io.local.get("note.md")!.data),
        "local-version",
        "An unverified reused copy must not replace the original"
    );
    assertEquals(io.pushes.length, 1, "A failed reused-copy verification must not republish or overwrite");

    io.corruptRemote(conflictCopy, copyZip, "local-version");
    io.changeLocalAfterRemoteReadOnce = conflictCopy;
    const staleCopyPlan = planPreservingSync(await scanLocal(io), io.remote, common);
    await assertRejects(
        () => executePreservingSync(staleCopyPlan, io.remote, io),
        "A reused local alternate must still match its expected digest before replacing the original"
    );
    assertEquals(
        textOf(io.local.get("note.md")!.data),
        "local-version",
        "A changed local alternate must not replace the original"
    );
    assertEquals(io.pushes.length, 1, "A stale local alternate must not be republished");

    io.addLocal(conflictCopy, "local-version", localMtime);
    const retryPlan = planPreservingSync(await scanLocal(io), io.remote, common);
    const conflictProgress: string[] = [];
    const result = await executePreservingSync(retryPlan, io.remote, io, {
        onProgress: ({ stage, completed, total }) => {
            if (stage === "copy" || stage === "replace") {
                conflictProgress.push(`${stage}:${completed}/${total}`);
            }
        },
    });
    assertEquals(
        conflictProgress,
        ["copy:0/1", "copy:1/1", "replace:0/1", "replace:1/1"],
        "A reused conflict copy and the verified replacement each complete their own stage"
    );

    assertEquals(
        textOf(io.local.get("note.md")!.data),
        "remote-version",
        "Retry should install the verified remote version"
    );
    assertEquals(
        textOf(io.local.get(conflictCopy)!.data),
        "local-version",
        "Retry should retain the original local bytes"
    );
    assertEquals(io.pushes.length, 1, "Retry should reuse the already-published copy without duplicating it");
    assertEquals(result.copies, [conflictCopy], "Retry should report the stable collision-safe copy path");
    assertEquals(result.pushed, [], "Retry should not republish a matching remote copy");
    assertEquals(
        result.common.get("note.md"),
        await digestText("remote-version"),
        "Original path should converge to the remote version"
    );
    assertEquals(result.common.get(conflictCopy), localDigest, "Conflict copy should join the common baseline");
});

Deno.test("executor chooses another copy name if a folder occupies the first candidate", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("note.md", "remote");
    io.addLocal("note.md", "local");
    const baseCandidate = "note (conflict 1970-01-01).md";
    const create = io.createLocal.bind(io);
    io.createLocal = (path, data, mtime) => path === baseCandidate ? Promise.resolve(false) : create(path, data, mtime);
    const plan = planPreservingSync(await scanLocal(io), io.remote, new Map());
    const result = await executePreservingSync(plan, io.remote, io);
    assert(result.copies.length === 1 && result.copies[0] !== baseCandidate, "A different name must be used");
    assertEquals(textOf(io.local.get(result.copies[0])!.data), "local", "The fallback copy keeps the local edit");
});

Deno.test("executor rejects stale local and remote snapshots before propagation", async () => {
    const localIo = new MemorySyncIO();
    localIo.addLocal("upload.md", "preview-version");
    const localPlan = planPreservingSync(await scanLocal(localIo), localIo.remote, new Map());
    localIo.addLocal("upload.md", "changed-after-preview");
    await assertRejects(
        () => executePreservingSync(localPlan, localIo.remote, localIo),
        "Changed local source should fail the preview digest recheck"
    );
    assertEquals(localIo.pushes.length, 0, "Stale local content must not be pushed");

    const remoteIo = new MemorySyncIO();
    await remoteIo.seedRemote("download.md", "remote-content");
    const remotePlan = planPreservingSync(new Map(), remoteIo.remote, new Map());
    remoteIo.makeRemoteStale();
    await assertRejects(
        () => executePreservingSync(remotePlan, remoteIo.remote, remoteIo),
        "Changed remote catalogue should fail verification before a local write"
    );
    assertEquals(remoteIo.local.has("download.md"), false, "Stale remote content must not be installed");

    const midReadIo = new MemorySyncIO();
    await midReadIo.seedRemote("download.md", "remote-content");
    const midReadPlan = planPreservingSync(new Map(), midReadIo.remote, new Map());
    midReadIo.staleAfterRemoteReadOnce = true;
    await assertRejects(
        () => executePreservingSync(midReadPlan, midReadIo.remote, midReadIo),
        "Remote catalogue changes during a read should fail before local commit"
    );
    assertEquals(midReadIo.local.has("download.md"), false, "A stale remote read must not be committed locally");
});

Deno.test("executor verifies remote bytes before overwriting a local file", async () => {
    const io = new MemorySyncIO();
    await io.seedRemote("note.md", "remote-content", 3000);
    io.addLocal("note.md", "common-content", 1000);
    const common = new Map([["note.md", await digestText("common-content")]]);
    const plan = planPreservingSync(await scanLocal(io), io.remote, common);
    const zipName = io.remote["note.md"].history[0].zipName;
    io.corruptRemote("note.md", zipName, "corrupt-content");

    await assertRejects(
        () => executePreservingSync(plan, io.remote, io),
        "Corrupt remote bytes should fail digest verification"
    );
    assertEquals(
        textOf(io.local.get("note.md")!.data),
        "common-content",
        "Unverified bytes must not overwrite local content"
    );
});

async function assertRejects(action: () => Promise<unknown>, message: string): Promise<void> {
    let rejected = false;
    try {
        await action();
    } catch {
        rejected = true;
    }
    assert(rejected, message);
}
