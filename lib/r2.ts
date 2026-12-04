// Cloudflare R2 storage for submissions, behind the same DriveIo shape as
// Google Drive. The browser still sends file bytes straight to storage, here
// through a presigned PUT URL.
//
// R2 has no folders: a "folder id" is a key prefix, and a file's id is its
// full key, `<folder>/<uuid>/<name>`. The uuid keeps two files with the same
// name from overwriting each other.
import { randomUUID } from "node:crypto";
import { AwsClient } from "aws4fetch";
import type { DriveIo } from "@/lib/google/drive";

// How long a presigned link works.
const UPLOAD_SECONDS = 4 * 60 * 60; // longer than UPLOAD_WINDOW_MS
const DOWNLOAD_SECONDS = 12 * 60 * 60;
const TRASH_PREFIX = "trash/";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

let cached: AwsClient | undefined;
function client() {
  cached ??= new AwsClient({
    accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
    secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY"),
    service: "s3",
    region: "auto",
  });
  return cached;
}

function objectUrl(key: string): string {
  const path = key.split("/").map(encodeURIComponent).join("/");
  return `https://${requireEnv("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com/${requireEnv("R2_BUCKET")}/${path}`;
}

async function presign(key: string, method: "GET" | "PUT", seconds: number) {
  const url = new URL(objectUrl(key));
  url.searchParams.set("X-Amz-Expires", String(seconds));
  const signed = await client().sign(url.toString(), { method, aws: { signQuery: true } });
  return signed.url;
}

async function send(key: string, init: RequestInit = {}) {
  return client().fetch(objectUrl(key), init);
}

// "<folder>/<uuid>/<name>" -> its parts; null for a key not made by us.
const FILE_KEY = /^(.+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/]+)$/;

export function parseFileKey(key: string) {
  const m = FILE_KEY.exec(key);
  return m ? { folder: m[1], name: m[3] } : null;
}

export function newFileKey(folder: string, name: string): string {
  // A "/" in a name would add a segment; cleanFileName already drops them.
  return `${folder}/${randomUUID()}/${name.replace(/\//g, "_")}`;
}

export const r2: DriveIo = {
  rootFolderId() {
    return "submissions";
  },

  async createFolder(name, parentId) {
    return `${parentId}/${name.replace(/\//g, "-").trim()}`;
  },

  // Keys cannot be renamed; the stored prefix keeps the old title.
  async renameFolder() {},

  async createUploadSession({ name, parentId }) {
    return presign(newFileKey(parentId, name), "PUT", UPLOAD_SECONDS);
  },

  async getFile(key) {
    const parts = parseFileKey(key);
    if (!parts) return null;
    const res = await send(key, { method: "HEAD" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`R2 HEAD failed (${res.status})`);
    return {
      id: key,
      name: parts.name,
      size: Number(res.headers.get("content-length") ?? -1),
      parents: [parts.folder],
    };
  },

  // Moved under trash/, which a bucket lifecycle rule empties after 30 days.
  async trashFile(key) {
    const copy = await send(TRASH_PREFIX + key, {
      method: "PUT",
      headers: {
        "x-amz-copy-source": `/${requireEnv("R2_BUCKET")}/${key.split("/").map(encodeURIComponent).join("/")}`,
      },
    });
    // Already deleted by hand.
    if (copy.status === 404) return;
    if (!copy.ok) throw new Error(`R2 copy to trash failed (${copy.status})`);
    const del = await send(key, { method: "DELETE" });
    if (!del.ok && del.status !== 404) throw new Error(`R2 delete failed (${del.status})`);
  },
};

// Uploads a whole file body, for the migration from Drive.
export async function putObject(key: string, body: ReadableStream | Uint8Array, size: number, mime: string) {
  const res = await send(key, {
    method: "PUT",
    headers: { "Content-Length": String(size), "Content-Type": mime },
    body: body as BodyInit,
    // Needed by Node's fetch to stream a request body.
    duplex: "half",
  } as RequestInit);
  if (!res.ok) throw new Error(`R2 PUT failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
}

export function r2FileUrl(key: string): Promise<string> {
  return presign(key, "GET", DOWNLOAD_SECONDS);
}
