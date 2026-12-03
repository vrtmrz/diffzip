import { withTransfer } from "@vrtmrz/rpc";
import { serveWorkerRpc, type MessagePortLike } from "@vrtmrz/rpc/worker";
import { zipSync, type ZippableFile } from "fflate";
import { archiveWorkerContract } from "./ArchiveWorkerContract.ts";

declare const self: MessagePortLike<never>;

serveWorkerRpc({
    contract: archiveWorkerContract,
    port: self,
    register(endpoint) {
        endpoint.handle("compress", (_context, files) => {
            const input = Object.fromEntries(files.map(({ filename, content, mtime }): [string, ZippableFile] =>
                [filename, [content, { mtime }]],
            ));
            const zip = zipSync(input, { level: 9 });
            return withTransfer(zip, [zip.buffer]);
        });
    },
});
