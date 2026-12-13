import fs from "node:fs";
import path from "node:path";

const GOOGLE_DRIVE_API_KEY = process.env.GOOGLE_DRIVE_API_KEY?.trim() || "";
const TELEGRAM_MAX_BYTES = 49 * 1024 * 1024; // ~49 MB safety margin under Telegram's 50 MB bot upload limit

/**
 * Extract Google Drive folder ID from a Drive URL.
 * @param {string} url
 * @returns {string|null}
 */
export function extractFolderId(url) {
  if (!url) return null;
  const match = url.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const idParam = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return idParam ? idParam[1] : null;
}

/**
 * Decode basic HTML entities found in Drive embeddedfolderview titles.
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

/**
 * List direct children (folders and files) of a public Google Drive folder
 * using the official Drive v3 API if GOOGLE_DRIVE_API_KEY is set, otherwise
 * using Google Drive's public embeddedfolderview endpoint.
 *
 * @param {string} folderId
 * @returns {Promise<Array<{id: string, name: string, isFolder: boolean, type: string, size?: number}>>}
 */
export async function listDriveFolder(folderId) {
  if (GOOGLE_DRIVE_API_KEY) {
    return listDriveFolderViaApi(folderId);
  }
  return listDriveFolderViaEmbed(folderId);
}

async function listDriveFolderViaApi(folderId) {
  const items = [];
  let pageToken = "";

  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: "nextPageToken,files(id,name,mimeType,size)",
      pageSize: "1000",
      key: GOOGLE_DRIVE_API_KEY,
    });
    if (pageToken) params.set("pageToken", pageToken);

    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
      { signal: AbortSignal.timeout(15000) }
    );
    if (!res.ok) {
      throw new Error(`Drive API error ${res.status} for folder ${folderId}`);
    }
    const data = await res.json();
    for (const f of data.files || []) {
      const isFolder = f.mimeType === "application/vnd.google-apps.folder";
      items.push({
        id: f.id,
        name: f.name,
        isFolder,
        type: f.mimeType || "file",
        size: f.size ? Number(f.size) : undefined,
      });
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken);

  return items;
}

async function listDriveFolderViaEmbed(folderId) {
  const url = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; TelegramBot/1.0)",
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch Drive folder ${folderId}: HTTP ${res.status}`);
  }

  const html = await res.text();
  const entries = [];
  const entryRegex =
    /<div class="flip-entry" id="entry-([a-zA-Z0-9_-]+)"[\s\S]*?<a href="([^"]+)"[\s\S]*?(?:alt="([^"]*)")?[\s\S]*?<div class="flip-entry-title">([\s\S]*?)<\/div>/g;

  let match;
  while ((match = entryRegex.exec(html)) !== null) {
    const [, id, href, alt = "", rawTitle] = match;
    const name = decodeHtmlEntities(rawTitle.replace(/<[^>]+>/g, "").trim());
    const isFolder =
      href.includes("/folders/") || alt.toLowerCase() === "folder";

    entries.push({
      id,
      name,
      isFolder,
      type: alt || (isFolder ? "Folder" : "File"),
    });
  }

  return entries;
}

/**
 * Recursively index a Google Drive folder into organized categories.
 * Root-level files go into a "ملفات عامة" (or "General") category if subfolders exist,
 * or directly under the subject if there are no subfolders.
 *
 * @param {string} folderId
 * @param {number} maxDepth
 * @returns {Promise<{categories: Array<{name: string, files: Array}>}>}
 */
export async function indexDriveSubject(folderId, maxDepth = 3) {
  const categories = [];
  const rootFiles = [];

  async function walk(currentFolderId, prefix, depth) {
    const children = await listDriveFolder(currentFolderId);
    // Sort folders first, then files alphabetically
    children.sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      return a.name.localeCompare(b.name, "ar");
    });

    const filesHere = [];
    for (const child of children) {
      if (child.isFolder) {
        if (depth < maxDepth) {
          const nextPrefix = prefix ? `${prefix} / ${child.name}` : child.name;
          await walk(child.id, nextPrefix, depth + 1);
        }
      } else {
        filesHere.push({
          id: child.id,
          name: child.name,
          type: child.type,
          ...(child.size ? { size: child.size } : {}),
        });
      }
    }

    if (filesHere.length > 0) {
      if (!prefix) {
        rootFiles.push(...filesHere);
      } else {
        categories.push({
          name: prefix,
          files: filesHere,
        });
      }
    }
  }

  await walk(folderId, "", 0);

  if (rootFiles.length > 0) {
    categories.unshift({
      name: categories.length > 0 ? "ملفات رئيسية" : "ملفات المادة",
      files: rootFiles,
    });
  }

  return { categories };
}

/**
 * Download a file from Google Drive into a Buffer.
 * Handles Google Docs/Slides/Sheets export as PDF and direct binary downloads.
 *
 * @param {string} fileId
 * @param {string} fileName
 * @param {string} [mimeOrType]
 * @returns {Promise<{buffer: Buffer, fileName: string, tooLarge?: boolean, directUrl: string}>}
 */
export async function downloadDriveFile(fileId, fileName, mimeOrType = "") {
  const directUrl = `https://drive.google.com/file/d/${fileId}/view`;
  const lowerType = (mimeOrType || "").toLowerCase();

  let downloadUrl;
  let finalName = fileName;

  if (GOOGLE_DRIVE_API_KEY && !lowerType.startsWith("application/vnd.google-apps.")) {
    downloadUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${GOOGLE_DRIVE_API_KEY}`;
  } else if (lowerType.includes("google-apps.document") || lowerType === "google docs") {
    downloadUrl = `https://docs.google.com/document/d/${fileId}/export?format=pdf`;
    if (!finalName.toLowerCase().endsWith(".pdf")) finalName += ".pdf";
  } else if (lowerType.includes("google-apps.presentation") || lowerType === "google slides") {
    downloadUrl = `https://docs.google.com/presentation/d/${fileId}/export/pdf`;
    if (!finalName.toLowerCase().endsWith(".pdf")) finalName += ".pdf";
  } else if (lowerType.includes("google-apps.spreadsheet") || lowerType === "google sheets") {
    downloadUrl = `https://docs.google.com/spreadsheets/d/${fileId}/export?format=pdf`;
    if (!finalName.toLowerCase().endsWith(".pdf")) finalName += ".pdf";
  } else {
    downloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
  }

  const res = await fetch(downloadUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; TelegramBot/1.0)",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(45000),
  });

  if (!res.ok) {
    throw new Error(`Failed to download file ${fileId}: HTTP ${res.status}`);
  }

  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > TELEGRAM_MAX_BYTES) {
    return { buffer: null, fileName: finalName, tooLarge: true, directUrl };
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/html")) {
    // Drive returned an HTML page (e.g., permission issue or confirmation fallback)
    const html = await res.text();
    const confirmMatch = html.match(/href="(\/uc\?export=download[^"]+)"/);
    if (confirmMatch) {
      const retryUrl = `https://drive.google.com${confirmMatch[1].replace(/&amp;/g, "&")}`;
      const retryRes = await fetch(retryUrl, {
        redirect: "follow",
        signal: AbortSignal.timeout(45000),
      });
      if (!retryRes.ok) {
        throw new Error(`Retry download failed for ${fileId}: HTTP ${retryRes.status}`);
      }
      const arr = await retryRes.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length > TELEGRAM_MAX_BYTES) {
        return { buffer: null, fileName: finalName, tooLarge: true, directUrl };
      }
      return { buffer: buf, fileName: finalName, tooLarge: false, directUrl };
    }
    throw new Error(`Drive returned HTML instead of file for ${fileId}`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  if (buffer.length > TELEGRAM_MAX_BYTES) {
    return { buffer: null, fileName: finalName, tooLarge: true, directUrl };
  }

  return { buffer, fileName: finalName, tooLarge: false, directUrl };
}

/**
 * Sanitize a file or folder name for safe local filesystem storage.
 * @param {string} name
 * @returns {string}
 */
export function sanitizeFileName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim() || "untitled";
}

/**
 * Save a downloaded buffer to disk under destDir.
 * @param {string} destDir
 * @param {string} fileName
 * @param {Buffer} buffer
 */
export function saveBufferToDisk(destDir, fileName, buffer) {
  fs.mkdirSync(destDir, { recursive: true });
  const target = path.join(destDir, sanitizeFileName(fileName));
  fs.writeFileSync(target, buffer);
  return target;
}

const YEAR_ORDER = ["First year", "Second year", "Third year", "Fourth year"];

/**
 * Discover subjects from the root Drive folder (Year -> Semester -> Subject)
 * and merge with existing subject metadata (keywords, notes).
 *
 * @param {string} rootFolderId
 * @param {Array} existingItems
 * @returns {Promise<Array>}
 */
export async function discoverRootSubjects(rootFolderId, existingItems = []) {
  const byFolderId = new Map(
    existingItems.map((item) => [item.folderId || extractFolderId(item.link), item])
  );

  const discovered = [];
  const years = await listDriveFolder(rootFolderId);
  years.sort((a, b) => {
    const ia = YEAR_ORDER.indexOf(a.name);
    const ib = YEAR_ORDER.indexOf(b.name);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const y of years) {
    if (!y.isFolder) continue;
    const semesters = await listDriveFolder(y.id);
    for (const s of semesters) {
      if (!s.isFolder) continue;
      const subjects = await listDriveFolder(s.id);
      for (const subj of subjects) {
        if (!subj.isFolder) continue;
        const existing = byFolderId.get(subj.id);
        if (existing) {
          discovered.push(existing);
        } else {
          discovered.push({
            subject: subj.name,
            year: y.name,
            semester: s.name,
            keywords: subj.name.toLowerCase().split(/[\s_-]+/).filter(Boolean),
            link: `https://drive.google.com/drive/folders/${subj.id}`,
            notes: `${y.name} - ${s.name}`,
            folderId: subj.id,
            categories: [],
          });
        }
      }
    }
  }

  return discovered;
}
