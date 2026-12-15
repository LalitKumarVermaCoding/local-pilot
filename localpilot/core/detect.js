'use strict';
// Suggests run commands by looking at what kind of project the workspace is.
const fs = require('fs');
const path = require('path');

function exists(root, ...p) { return fs.existsSync(path.join(root, ...p)); }

function findFirst(root, pred, depth = 3) {
  const stack = [[root, 0]];
  while (stack.length) {
    const [dir, d] = stack.shift();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (pred(e)) return path.relative(root, path.join(dir, e.name));
      if (e.isDirectory() && d < depth && !/^(node_modules|\.git|Pods|build|DerivedData|\.gradle)$/.test(e.name)) stack.push([path.join(dir, e.name), d + 1]);
    }
  }
  return null;
}

function suggestRunCommands(root) {
  const out = [];
  // web / React / React Native / Expo
  const pkgDirs = ['', 'web', 'app', 'frontend', 'client'].filter((d) => exists(root, d, 'package.json'));
  for (const d of pkgDirs) {
    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(path.join(root, d, 'package.json'), 'utf8')); } catch { continue; }
    const scripts = pkg.scripts || {};
    const pre = d ? `cd ${d} && ` : '';
    const runner = exists(root, d, 'yarn.lock') ? 'yarn' : exists(root, d, 'pnpm-lock.yaml') ? 'pnpm' : 'npm run';
    for (const s of ['dev', 'start', 'ios', 'android', 'web', 'serve']) if (scripts[s]) out.push({ label: `${runner} ${s}${d ? ' (' + d + ')' : ''}`, command: `${pre}${runner} ${s}` });
  }
  // Android (Gradle)
  const gradlew = findFirst(root, (e) => e.isFile() && e.name === 'gradlew', 2);
  if (gradlew) {
    const dir = path.dirname(gradlew);
    const pre = dir && dir !== '.' ? `cd ${dir} && ` : '';
    out.push({ label: 'Android: build & install debug', command: `${pre}./gradlew installDebug` });
    out.push({ label: 'Android: install & launch (edit package/activity)', command: `${pre}./gradlew installDebug && adb shell am start -n com.example.app/.MainActivity` });
  }
  // Flutter
  if (exists(root, 'pubspec.yaml')) out.push({ label: 'Flutter run', command: 'flutter run' });
  // iOS (Xcode)
  const ws = findFirst(root, (e) => e.isDirectory() && e.name.endsWith('.xcworkspace') && !e.name.startsWith('project'), 3);
  const proj = findFirst(root, (e) => e.isDirectory() && e.name.endsWith('.xcodeproj'), 3);
  if (ws || proj) {
    const target = ws ? `-workspace "${ws}"` : `-project "${proj}"`;
    const scheme = path.basename(ws || proj).replace(/\.(xcworkspace|xcodeproj)$/, '');
    out.push({
      label: 'iOS Simulator: build, install, launch (edit scheme/bundle id/device)',
      command: `xcodebuild ${target} -scheme "${scheme}" -destination 'platform=iOS Simulator,name=iPhone 15' -derivedDataPath build/lp build && ` +
        `xcrun simctl boot 'iPhone 15' 2>/dev/null; open -a Simulator; ` +
        `xcrun simctl install booted "$(ls -d build/lp/Build/Products/Debug-iphonesimulator/*.app | head -1)" && ` +
        `xcrun simctl launch booted com.example.${scheme}`,
    });
  }
  return out;
}

module.exports = { suggestRunCommands };
