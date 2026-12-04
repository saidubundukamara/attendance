// Where submission files live. STORAGE=r2 sends new files to Cloudflare R2;
// anything else keeps Google Drive. R2 ids always contain "/" and Drive ids
// never do, so files stored before the switch still open and remove.
import { driveFileUrl, driveFolderUrl, googleDrive, type DriveIo } from "@/lib/google/drive";
import { r2 } from "@/lib/r2";

export const isR2Id = (id: string) => id.includes("/");

const writer = (): DriveIo => (process.env.STORAGE === "r2" ? r2 : googleDrive);
const owner = (id: string): DriveIo => (isR2Id(id) ? r2 : googleDrive);

export const storage: DriveIo = {
  rootFolderId: () => writer().rootFolderId(),
  createFolder: (name, parentId) => writer().createFolder(name, parentId),
  renameFolder: (id, name) => owner(id).renameFolder(id, name),
  createUploadSession: (file) => writer().createUploadSession(file),
  getFile: (id) => owner(id).getFile(id),
  trashFile: (id) => owner(id).trashFile(id),
};

// R2 files open through /api/files, which checks the lecturer is signed in
// and redirects to a short-lived link.
export function fileUrl(id: string): string {
  return isR2Id(id) ? `/api/files?id=${encodeURIComponent(id)}` : driveFileUrl(id);
}

// R2 has no folder page to open.
export function folderUrl(id: string): string | null {
  return isR2Id(id) ? null : driveFolderUrl(id);
}
