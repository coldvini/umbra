// In-app auto-updater for Umbra.
//
// Umbra ships outside the App Store and is only ad-hoc signed, so it can't use
// Squirrel / electron-updater (those need a Developer ID signature to relaunch
// an update on macOS). Instead we fetch the matching-arch .zip straight from
// the latest GitHub release, swap the running .app bundle in place, clear its
// quarantine flag and relaunch — no trip to the website, no manual download or
// drag. If the app can't be replaced where it lives (e.g. it's in a folder the
// user can't write to), the UI falls back to opening the release page.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const REPO = 'coldvini/umbra';
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASE_PAGE = `https://github.com/${REPO}/releases/latest`;

const newer = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

// Single-quote a string for safe use inside /bin/sh -c '...'.
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The running app's .app bundle, e.g. /Applications/Umbra.app
function bundlePath() {
  const exe = app.getPath('exe'); // …/Umbra.app/Contents/MacOS/Umbra
  const i = exe.indexOf('.app/');
  return i === -1 ? null : exe.slice(0, i + 4);
}

// Can we actually replace the app where it lives? (Updates need write access to
// the bundle's parent directory, e.g. /Applications.)
function canSelfInstall() {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  const bundle = bundlePath();
  if (!bundle || !fs.existsSync(bundle)) return false;
  try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); return true; } catch { return false; }
}

// Look for a newer release and the .zip asset that matches this Mac's arch.
async function check() {
  const res = await fetch(LATEST_API, { headers: { 'User-Agent': 'Umbra', Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`release check failed (${res.status})`);
  const rel = await res.json();
  const version = String(rel.tag_name || '').replace(/^v/, '');
  if (!version || !newer(version, app.getVersion())) return null;
  const want = `-${process.arch}.zip`; // "-arm64.zip" or "-x64.zip"
  const asset = (rel.assets || []).find((a) => typeof a.name === 'string' && a.name.endsWith(want));
  return {
    version,
    notes: typeof rel.body === 'string' ? rel.body : '',
    page: rel.html_url || RELEASE_PAGE,
    asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size || 0 } : null,
  };
}

// Stream the release zip to disk, reporting 0–99% as it goes.
async function download(asset, dir, onProgress = () => {}) {
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, asset.name);
  const res = await fetch(asset.url, { headers: { 'User-Agent': 'Umbra', Accept: 'application/octet-stream' } });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || asset.size || 0;
  const out = fs.createWriteStream(dest);
  let got = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
      if (total) onProgress(Math.min(99, Math.round((got / total) * 100)));
    }
  } catch (e) {
    out.destroy();
    try { fs.rmSync(dest, { force: true }); } catch {}
    throw e;
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  return dest;
}

// Unpack the downloaded zip and schedule the swap-and-relaunch. The caller
// quits the app right after; a detached helper waits for us to exit, replaces
// the bundle, re-clears quarantine and reopens Umbra. Throws before quitting if
// anything is wrong, so a failed update never leaves the app half-replaced.
function apply(zipPath) {
  if (!canSelfInstall()) throw new Error('no-permission');
  const bundle = bundlePath();

  const stage = path.join(path.dirname(zipPath), 'extract');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const unzip = spawnSync('/usr/bin/ditto', ['-x', '-k', zipPath, stage]);
  if (unzip.status !== 0) throw new Error('could not unpack the update');
  const appName = fs.readdirSync(stage).find((n) => n.endsWith('.app'));
  if (!appName) throw new Error('the update did not contain an app');
  const fresh = path.join(stage, appName);
  spawnSync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', fresh]);

  // ditto (not mv) so the swap works even across volumes; quarantine is cleared
  // again on the installed copy so Gatekeeper doesn't warn on relaunch.
  const script =
    `while /bin/kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done; ` +
    `/bin/rm -rf ${sh(bundle)} && /usr/bin/ditto ${sh(fresh)} ${sh(bundle)} && ` +
    `/usr/bin/xattr -dr com.apple.quarantine ${sh(bundle)}; ` +
    `/usr/bin/open ${sh(bundle)}`;
  const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' });
  child.unref();
}

module.exports = { check, download, apply, canSelfInstall, bundlePath, RELEASE_PAGE };
