import { describe, expect, it, vi } from "vitest";

const requestUrlMock = vi.hoisted(() => vi.fn());
const normalizePathMock = vi.hoisted(() => vi.fn((path: string) => path));
vi.mock("obsidian", () => ({
    requestUrl: requestUrlMock,
    normalizePath: normalizePathMock,
}));
vi.mock("@aws-sdk/client-s3", () => ({
    S3: class S3Mock {},
}));

import type { S3 } from "@aws-sdk/client-s3";
import { S3Bucket } from "../../src/StorageAccessor/S3Bucket.ts";
import type { StorageAccessorHost } from "../../src/StorageAccessor/storage-accessor-types.ts";

function arrayBuffer(text: string): ArrayBuffer {
    return new TextEncoder().encode(text).buffer;
}

type FakeS3Client = {
    getObject: (input: Record<string, unknown>) => Promise<unknown>;
    putObject: (input: Record<string, unknown>) => Promise<unknown>;
};

class TestS3Bucket extends S3Bucket {
    constructor(plugin: StorageAccessorHost, private readonly fakeClient: FakeS3Client) {
        super(plugin);
    }

    override async getClient(): Promise<S3> {
        return this.fakeClient as unknown as S3;
    }
}

function createBucket(fakeClient: FakeS3Client): S3Bucket {
    const plugin = {
        app: {},
        settings: {
            bucket: "bucket",
            passphraseOfZip: "",
        },
    } as unknown as StorageAccessorHost;
    return new TestS3Bucket(plugin, fakeClient);
}

describe("S3Bucket versioned TOC storage", () => {
    it("uses the ETag as a stable revision and confirms key absence explicitly", async () => {
        const bytes = new TextEncoder().encode("catalogue");
        let missing = false;
        const client: FakeS3Client = {
            getObject: async () => {
                if (missing) {
                    const error = new Error("missing") as Error & { name: string };
                    error.name = "NoSuchKey";
                    throw error;
                }
                return {
                    ETag: "\"opaque-etag\"",
                    Body: { transformToByteArray: async () => bytes },
                };
            },
            putObject: async () => ({ $metadata: { httpStatusCode: 200 } }),
        };
        const bucket = createBucket(client);

        const first = await bucket.readVersionedTOC("toc");
        const second = await bucket.readVersionedTOC("toc");
        expect(first.revision).toBe("\"opaque-etag\"");
        expect(second.revision).toBe(first.revision);
        expect([...new Uint8Array(first.content!)]).toEqual([...bytes]);

        missing = true;
        await expect(bucket.readVersionedTOC("toc")).resolves.toEqual({ content: null, revision: null });
    });

    it("does not treat an unrelated 404 as an absent key", async () => {
        const client: FakeS3Client = {
            getObject: async () => {
                const error = new Error("bucket missing") as Error & {
                    name: string;
                    $metadata: { httpStatusCode: number };
                };
                error.name = "NoSuchBucket";
                error.$metadata = { httpStatusCode: 404 };
                throw error;
            },
            putObject: async () => ({ $metadata: { httpStatusCode: 200 } }),
        };
        const bucket = createBucket(client);
        await expect(bucket.readVersionedTOC("toc")).rejects.toThrow("bucket missing");
    });

    it("applies conditional headers and propagates failed publication", async () => {
        const requests: Record<string, unknown>[] = [];
        let fail = false;
        const client: FakeS3Client = {
            getObject: async () => ({
                ETag: "\"old\"",
                Body: { transformToByteArray: async () => new Uint8Array() },
            }),
            putObject: async (input) => {
                requests.push(input);
                if (fail) throw new Error("PreconditionFailed");
                return { $metadata: { httpStatusCode: 200 } };
            },
        };
        const bucket = createBucket(client);

        await bucket.writeVersionedTOC("toc", arrayBuffer("new"), null);
        await bucket.writeVersionedTOC("toc", arrayBuffer("next"), "\"old\"");
        expect(requests[0].IfNoneMatch).toBe("*");
        expect(requests[1].IfMatch).toBe("\"old\"");

        fail = true;
        await expect(bucket.writeVersionedTOC("toc", arrayBuffer("failed"), "\"old\"")).rejects.toThrow(
            "PreconditionFailed",
        );
    });
});
