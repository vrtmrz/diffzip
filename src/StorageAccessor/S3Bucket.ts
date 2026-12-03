import { S3 } from "@aws-sdk/client-s3";
import { normalizePath, type Stat } from "obsidian";
import { ObsHttpHandler } from "../ObsHttpHandler.ts";
import { StorageAccessor } from "./StorageAccessor.ts";
import { FileType, StorageAccessorTypes } from "./storage-accessor-types.ts";
import { toArrayBuffer } from "../util.ts";

type S3ReadError = {
    name?: string;
    Code?: string;
    code?: string;
};

function isMissingS3Key(error: unknown): boolean {
    if (typeof error != "object" || error === null) return false;
    const candidate = error as S3ReadError;
    return candidate.name === "NoSuchKey" || candidate.Code === "NoSuchKey" || candidate.code === "NoSuchKey";
}

export class S3Bucket extends StorageAccessor {
    type = StorageAccessorTypes.S3;
    sep = "/";

    normalizePath(path: string): string {
        return normalizePath(path);
    }

    createFolder(absolutePath: string): Promise<void> {
        // S3 does not have folder concept. So, we don't need to create folder.
        return Promise.resolve();
    }
    override ensureDirectory(fullPath: string): Promise<void> {
        return Promise.resolve();
    }

    async checkType(path: string): Promise<FileType> {
        const client = await this.getClient();
        try {
            await client.headObject({
                Bucket: this.settings.bucket,
                Key: path,
            });
            return FileType.File;
        } catch {
            return FileType.Missing;
        }
    }

    async getClient() {
        await Promise.resolve();
        const client = new S3({
            endpoint: this.settings.endPoint,
            region: this.settings.region,
            forcePathStyle: true,
            credentials: {
                accessKeyId: this.settings.accessKey,
                secretAccessKey: this.settings.secretKey,
            },
            requestHandler: this.settings.useCustomHttpHandler ? new ObsHttpHandler(undefined, undefined) : undefined,
        });
        return client;
    }

    async _writeBinary(fullPath: string, data: ArrayBuffer) {
        const client = await this.getClient();
        try {
            const r = await client.putObject({
                Bucket: this.settings.bucket,
                Key: fullPath,
                Body: new Uint8Array(data),
            });
            return ~~((r.$metadata.httpStatusCode ?? 500) / 100) == 2;
        } catch {
            return false;
        }
    }

    async _readBinary(fullPath: string, preventCache = false) {
        const client = await this.getClient();
        const result = await client.getObject({
            Bucket: this.settings.bucket,
            Key: fullPath,
            ResponseCacheControl: preventCache ? "no-cache" : undefined
        });
        if (!result.Body) return false;
        const resultByteArray = await result.Body.transformToByteArray() as Uint8Array<ArrayBuffer>;
        return toArrayBuffer(resultByteArray);
    }

    override async readVersionedTOC(path: string, mode: "decoded" | "raw" = "decoded"): Promise<{ content: ArrayBuffer | null; revision: string | null }> {
        const client = await this.getClient();
        let result;
        try {
            result = await client.getObject({
                Bucket: this.settings.bucket,
                Key: path,
                ResponseCacheControl: "no-cache",
            });
        } catch (error) {
            if (isMissingS3Key(error)) return { content: null, revision: null };
            throw error;
        }

        if (typeof result.ETag !== "string" || result.ETag.length === 0) {
            throw new Error(
                `S3 did not return an ETag for the TOC at ${path}. ` +
                "Check that the service returns ETag and that the bucket's CORS configuration exposes it for the standard HTTP handler.",
            );
        }
        if (!result.Body) {
            throw new Error("S3 returned no body for the TOC at " + path);
        }

        const stored = toArrayBuffer(await result.Body.transformToByteArray());
        return {
            content: mode === "raw" ? stored : await this.decodeBinaryForStorage(stored),
            revision: result.ETag,
        };
    }

    override async writeVersionedTOC(path: string, data: ArrayBuffer, revision: string | null): Promise<void> {
        await this.ensureDirectory(path);
        const client = await this.getClient();
        const stored = await this.encodeBinaryForStorage(data);
        const result = await client.putObject({
            Bucket: this.settings.bucket,
            Key: path,
            Body: new Uint8Array(stored),
            IfMatch: revision === null ? undefined : revision,
            IfNoneMatch: revision === null ? "*" : undefined,
        });
        if (~~((result.$metadata.httpStatusCode ?? 500) / 100) != 2) {
            throw new Error("S3 did not confirm publishing the TOC at " + path);
        }
    }

    async deleteBinary(path: string): Promise<boolean> {
        const client = await this.getClient();
        try {
            await client.deleteObject({
                Bucket: this.settings.bucket,
                Key: path,
            });
            return true;
        } catch {
            return false;
        }
    }

    stat(path: string): Promise<false | Stat> {
        throw new Error("Unsupported operation.");
    }
}
