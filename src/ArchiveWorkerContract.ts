import { call, defineContract } from "@vrtmrz/rpc";
import type { ArchiveInput } from "./ArchiveCompression.ts";
import type { XByteArray } from "./types.ts";

export const archiveWorkerContract = defineContract({
    compress: call<[files: readonly ArchiveInput[]], XByteArray>().transfer({ input: "required", result: "required" }),
});
