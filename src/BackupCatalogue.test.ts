import { encodeCatalogue, openBackupCatalogue, type CatalogueStorage } from "./BackupCatalogue.ts";
import type { FileInfos } from "./types.ts";

function assert(value: unknown, message: string): asserts value {
    if (!value) {
        throw new Error(message);
    }
}

function example(filename: string): FileInfos {
    return {
        [filename]: {
            filename, digest: "digest", mtime: 0,
            history: [{ zipName: "backup.zip", modified: "2020-01-01T00:00:00.000Z", digest: "digest" }],
        },
    };
}

class MemoryCatalogue implements CatalogueStorage {
    content: ArrayBuffer | null = null;
    version = 0;
    loseAcknowledgement = false;
    unreadable = false;

    readVersionedTOC() {
        if (this.unreadable) {
            return Promise.reject(new Error("read failed"));
        }
        return Promise.resolve({ content: this.content, revision: this.content ? String(this.version) : null });
    }

    async writeVersionedTOC(_path: string, data: ArrayBuffer, revision: string | null) {
        if ((await this.readVersionedTOC()).revision !== revision) {
            throw new Error("catalogue changed");
        }
        this.content = data;
        this.version++;
        if (this.loseAcknowledgement) {
            throw new Error("response lost");
        }
    }
}

const open = (storage: MemoryCatalogue) => openBackupCatalogue(storage, "backupinfo.md", JSON.parse, JSON.stringify);

Deno.test("catalogue publication does not overwrite a concurrent writer", async () => {
    const storage = new MemoryCatalogue();
    const first = await open(storage);
    const second = await open(storage);
    await first.publish(example("a.md"));
    const result = await second.publish(example("b.md")).then(() => "accepted", (error: Error) => error.message);
    assert(result === "catalogue changed", "A stale publish must be rejected");
    const current = await open(storage);
    assert(current.toc["a.md"] && !current.toc["b.md"], "The confirmed catalogue must remain intact");
});

Deno.test("committed bytes can confirm an unacknowledged write", async () => {
    const storage = new MemoryCatalogue();
    storage.loseAcknowledgement = true;
    const session = await open(storage);
    await session.publish(example("first.md"));
    await session.verify();
    await session.publish({ ...session.toc, ...example("second.md") });
    assert(Object.keys((await open(storage)).toc).length === 2, "Both publications must be retained");
});

Deno.test("opening a catalogue distinguishes confirmed absence from bad data and read errors", async () => {
    const storage = new MemoryCatalogue();
    assert(Object.keys((await open(storage)).toc).length === 0, "Only confirmed absence should start empty");
    storage.content = new TextEncoder().encode("[]").buffer;
    const invalid = await open(storage).then(() => false, () => true);
    assert(invalid, "Invalid data must prevent publication");
    storage.content = encodeCatalogue(example("existing.md"), JSON.stringify);
    storage.unreadable = true;
    const unreadable = await open(storage).then(() => false, () => true);
    assert(unreadable, "Read errors must prevent publication");
});
