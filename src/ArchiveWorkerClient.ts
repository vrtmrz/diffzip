import { withTransfer } from "@vrtmrz/rpc";
import { connectWorkerRpc, createWorkerPool } from "@vrtmrz/rpc/worker";
import { compressArchiveLocally, type ArchiveCompressor } from "./ArchiveCompression.ts";
import { archiveWorkerContract } from "./ArchiveWorkerContract.ts";
import { toArrayBuffer } from "./util.ts";

export function createArchiveWorker(source: string, signal?: AbortSignal) {
    if (typeof Worker !== "function" || typeof MessageChannel !== "function" || typeof URL.createObjectURL !== "function") {
        return undefined;
    }
    let url: string;
    try {
        url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    } catch {
        return undefined;
    }
    const pool = createWorkerPool({
        size: 1,
        createConnection: () => connectWorkerRpc({
            contract: archiveWorkerContract,
            createWorker: () => new Worker(url),
        }),
    });
    let closed = false;
    let useLocalCompression = false;

    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        signal?.removeEventListener("abort", close);
        pool.close();
        URL.revokeObjectURL(url);
    };
    signal?.addEventListener("abort", close, { once: true });
    if (signal?.aborted) {
        close();
    }

    const checkActive = () => {
        if (signal?.aborted || closed) {
            throw new Error("ZIP compression stopped.");
        }
    };
    const compress: ArchiveCompressor = async (files) => {
        checkActive();
        if (useLocalCompression) {
            return await compressArchiveLocally(files);
        }
        const lease = await pool.acquire().catch(() => null);
        checkActive();
        if (lease === null) {
            useLocalCompression = true;
            pool.close();
            URL.revokeObjectURL(url);
            return await compressArchiveLocally(files);
        }
        try {
            const input = files.map(({ filename, content, mtime }) => ({
                filename, content: new Uint8Array(toArrayBuffer(content)), mtime,
            }));
            const buffers = [...new Set(input.map(({ content }) => content.buffer))];
            return await lease.client.call.compress([withTransfer(input, buffers)]);
        } finally {
            lease.release();
        }
    };
    return { compress, close };
}
