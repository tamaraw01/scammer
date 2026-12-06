import fs from 'node:fs';
import path from 'node:path';

function findFiles(dir, filename) {
  const hits = [];
  if (!fs.existsSync(dir)) return hits;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'build') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      hits.push(...findFiles(full, filename));
    } else if (entry.name === filename) {
      hits.push(full);
    }
  }
  return hits;
}

const appleDir = path.join('src-tauri', 'gen', 'apple');
const plists = findFiles(appleDir, 'Info.plist');
if (plists.length === 0) {
  throw new Error(`No Info.plist found under ${appleDir}`);
}

const entries = [
  {
    key: 'NSCameraUsageDescription',
    val: '<string>Scammer uses your camera to scan documents locally on your device.</string>',
  },
  {
    key: 'NSPhotoLibraryUsageDescription',
    val: '<string>Scammer lets you choose document photos from your library to scan offline.</string>',
  },
  {
    key: 'NSPhotoLibraryAddUsageDescription',
    val: '<string>Scammer saves exported scanned images to your photo library.</string>',
  },
  {
    key: 'UIFileSharingEnabled',
    val: '<true/>',
  },
  {
    key: 'LSSupportsOpeningDocumentsInPlace',
    val: '<true/>',
  },
];

for (const plistPath of plists) {
  let content = fs.readFileSync(plistPath, 'utf8');
  if (!content.includes('CFBundleIdentifier')) continue;

  let changed = false;
  for (const item of entries) {
    if (!content.includes(`<key>${item.key}</key>`)) {
      content = content.replace(
        '</dict>',
        `\t<key>${item.key}</key>\n\t${item.val}\n</dict>`,
      );
      changed = true;
    }
  }

  if (changed) {
    fs.writeFileSync(plistPath, content);
    console.log(`Patched iOS Info.plist: ${plistPath}`);
  }
}
