import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverRootSubjects,
  downloadDriveFile,
  extractFolderId,
  indexDriveSubject,
  sanitizeFileName,
  saveBufferToDisk,
} from "../drive.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const LINKS_FILE = path.join(ROOT_DIR, "links.json");
const MATERIALS_FILE = path.join(ROOT_DIR, "materials.json");
const DOWNLOAD_DIR = path.join(ROOT_DIR, "materials");
const ROOT_DRIVE_FOLDER_ID =
  process.env.ROOT_DRIVE_FOLDER_ID?.trim() || "1EDrp71e8fzHHC9ZY4oXyXnt2KZHfCk_3";

const shouldDownload = process.argv.includes("--download");

/**
 * Discover subjects from the root Drive folder and merge with existing links.json metadata.
 */
async function loadAndDiscoverSubjects() {
  const existingLinks = JSON.parse(fs.readFileSync(LINKS_FILE, "utf8"));
  if (!ROOT_DRIVE_FOLDER_ID) return existingLinks;

  try {
    const discovered = await discoverRootSubjects(ROOT_DRIVE_FOLDER_ID, existingLinks);
    if (discovered.length > 0) {
      fs.writeFileSync(LINKS_FILE, JSON.stringify(discovered, null, 2), "utf8");
      return discovered;
    }
  } catch (err) {
    console.warn("⚠️ تعذر فحص الفولدر الرئيسي، جاري استخدام links.json:", err.message);
  }

  return existingLinks;
}

async function main() {
  const links = await loadAndDiscoverSubjects();
  const materials = [];

  console.log(`🔄 جاري فحص وتنظيم ${links.length} مادة من Google Drive...`);

  for (let i = 0; i < links.length; i++) {
    const item = links[i];
    const folderId = extractFolderId(item.link);
    process.stdout.write(`[${i + 1}/${links.length}] ${item.subject} ... `);

    if (!folderId) {
      console.log("⚠️ لا يوجد folder ID");
      materials.push({ ...item, categories: [] });
      continue;
    }

    try {
      const { categories } = await indexDriveSubject(folderId);
      const totalFiles = categories.reduce((sum, c) => sum + c.files.length, 0);
      console.log(`✅ ${categories.length} قسم، ${totalFiles} ملف`);

      materials.push({
        ...item,
        folderId,
        categories,
      });

      if (shouldDownload && totalFiles > 0) {
        const subjectDir = path.join(
          DOWNLOAD_DIR,
          sanitizeFileName(item.year || "Other"),
          sanitizeFileName(item.semester || "General"),
          sanitizeFileName(item.subject)
        );

        for (const cat of categories) {
          const catParts = cat.name.split(" / ").map(sanitizeFileName);
          const targetDir = path.join(subjectDir, ...catParts);

          for (const file of cat.files) {
            try {
              const { buffer, fileName, tooLarge } = await downloadDriveFile(
                file.id,
                file.name,
                file.type
              );
              if (tooLarge || !buffer) {
                console.log(`   ⏭️ تخطي (أكبر من 49MB): ${file.name}`);
                continue;
              }
              saveBufferToDisk(targetDir, fileName, buffer);
            } catch (dlErr) {
              console.warn(`   ❌ فشل تحميل ${file.name}: ${dlErr.message}`);
            }
          }
        }
      }
    } catch (err) {
      console.log(`❌ خطأ: ${err.message}`);
      materials.push({ ...item, folderId, categories: [] });
    }
  }

  fs.writeFileSync(MATERIALS_FILE, JSON.stringify(materials, null, 2), "utf8");
  const grandTotal = materials.reduce(
    (sum, m) => sum + m.categories.reduce((s, c) => s + c.files.length, 0),
    0
  );
  console.log(`\n🎉 تم حفظ الفهرس المنظم في materials.json (${grandTotal} ملف إجمالاً).`);
}

main().catch((err) => {
  console.error("Sync failed:", err);
  process.exit(1);
});
