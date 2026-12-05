import fs from 'node:fs';
import path from 'node:path';

function findFiles(dir, filename) {
  const hits = [];
  if (!fs.existsSync(dir)) return hits;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      hits.push(...findFiles(full, filename));
    } else if (entry.name === filename) {
      hits.push(full);
    }
  }
  return hits;
}

const manifestPath = path.join('src-tauri', 'gen', 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
let xml = fs.readFileSync(manifestPath, 'utf8');
if (!xml.includes('android.permission.CAMERA')) {
  xml = xml.replace(
    '<application',
    '<uses-permission android:name="android.permission.CAMERA" />\n    <application',
  );
  fs.writeFileSync(manifestPath, xml);
  console.log('Patched AndroidManifest.xml with CAMERA permission');
}

const gradlePath = path.join('src-tauri', 'gen', 'android', 'app', 'build.gradle.kts');
let gradle = fs.readFileSync(gradlePath, 'utf8');
if (!gradle.includes('useLegacyPackaging')) {
  gradle = gradle.replace(
    'android {',
    'android {\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }',
  );
  fs.writeFileSync(gradlePath, gradle);
  console.log('Patched build.gradle.kts with jniLibs.useLegacyPackaging = true');
}

const javaDir = path.join('src-tauri', 'gen', 'android', 'app', 'src', 'main', 'java');
const mainActivities = findFiles(javaDir, 'MainActivity.kt');
if (mainActivities.length === 0) {
  throw new Error(`No MainActivity.kt found under ${javaDir}`);
}

for (const ktPath of mainActivities) {
  const orig = fs.readFileSync(ktPath, 'utf8');
  const pkgMatch = orig.match(/^package\s+([^\s]+)/m);
  const pkg = pkgMatch ? pkgMatch[1] : 'io.github.tamaraw01.scammer';
  const patched = `package ${pkg}

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  @Suppress("DEPRECATION")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.statusBarColor = Color.parseColor("#1D1916")
    window.decorView.setBackgroundColor(Color.parseColor("#1D1916"))
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.parseColor("#1D1916"))
    WindowCompat.getInsetsController(window, content)?.isAppearanceLightStatusBars = false
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
      val bars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      windowInsets
    }
    ViewCompat.requestApplyInsets(content)
  }
}
`;
  fs.writeFileSync(ktPath, patched);
  console.log(`Patched MainActivity.kt: ${ktPath}`);
}
