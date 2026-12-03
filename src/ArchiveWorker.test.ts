import { withTransfer } from "@vrtmrz/rpc";
import { connectWorkerRpc, createWorkerPool } from "@vrtmrz/rpc/worker";
import { unzipSync } from "fflate";
import { createArchiveWorker } from "./ArchiveWorkerClient.ts";
import { archiveWorkerContract } from "./ArchiveWorkerContract.ts";

Deno.test("compression Worker transfers a ZIP readable by the normal archive format", async () => {
    const pool = createWorkerPool({
        size: 1,
        createConnection: () => connectWorkerRpc({
            contract: archiveWorkerContract,
            createWorker: () => new Worker(new URL("./ArchiveWorker.ts", import.meta.url), { type: "module" }),
        }),
    });
    try {
        const lease = await pool.acquire();
        try {
            const content = new TextEncoder().encode("preserved contents");
            const output = await lease.client.call.compress([withTransfer([
                { filename: "notes/example.md", content, mtime: 1_735_689_600_000 },
            ], [content.buffer])]);
            if (content.buffer.byteLength !== 0) {
                throw new Error("The input buffer stayed attached after transfer");
            }
            if (new TextDecoder().decode(unzipSync(output)["notes/example.md"]) !== "preserved contents") {
                throw new Error("The Worker ZIP did not preserve the selected member");
            }
        } finally {
            lease.release();
        }
    } finally {
        pool.close();
    }
});

Deno.test("compression setup allows local fallback if this runtime refuses Blob URLs", () => {
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error("Worker Blob URLs are disabled"); };
    try {
        if (createArchiveWorker("worker source") !== undefined) {
            throw new Error("The compression caller must be able to fall back");
        }
    } finally {
        URL.createObjectURL = original;
    }
});
