// Stands in for Steam's steamwebhelper.exe (its built-in Chromium). Under Wine 11 on
// macOS that browser paints Steam's windows black, and its separate network process
// can't finish sign-in ("Failed to poll auth session"). This wrapper starts the real
// helper, renamed to steamwebhelper.orig.exe, with --disable-gpu --single-process
// added, the fix used by macos-wine-steam and play-windows-steam-on-mac.
//
// --in-process-gpu keeps Chromium's compositor in the browser process: Wine's Mac driver
// can't present to a window from another process ("Cross-process child window Metal
// swapchains are not implemented"), so a separate GPU process leaves the window black.
// Only the main process gets it; the helpers crash with it.
//
// It also turns off Chromium's occlusion tracking, which stops painting windows it thinks
// are covered or off-screen. Steam's windows open off-screen under Wine and winfix.exe
// moves them on screen from another process; Wine doesn't report that move to Chromium's
// event hook, so the window stays "occluded" and shows black.
// Build: x86_64-w64-mingw32-gcc -O2 -s -municode -mwindows -o cefwrap.exe cefwrap.c
#include <windows.h>
#include <wchar.h>
#include <string.h>

static const wchar_t FEATURES[] = L"--disable-features=";
static const wchar_t OCCLUSION[] = L"CalculateNativeWinOcclusion";
static const wchar_t EXTRA[] = L" --disable-gpu --single-process --in-process-gpu --disable-backgrounding-occluded-windows";

static void put(wchar_t **p, const wchar_t *s, size_t n) {
  memcpy(*p, s, n * sizeof(wchar_t));
  *p += n;
}

// Everything after argv[0] in the raw command line, quotes kept as they were.
static const wchar_t *args_after_exe(const wchar_t *cmd) {
  if (*cmd == L'"') {
    cmd++;
    while (*cmd && *cmd != L'"') cmd++;
    if (*cmd) cmd++;
  } else {
    while (*cmd && *cmd != L' ' && *cmd != L'\t') cmd++;
  }
  while (*cmd == L' ' || *cmd == L'\t') cmd++;
  return cmd;
}

int WINAPI wWinMain(HINSTANCE a, HINSTANCE b, LPWSTR c, int d) {
  (void)a; (void)b; (void)c; (void)d;
  wchar_t self[MAX_PATH], real[MAX_PATH];
  DWORD n = GetModuleFileNameW(NULL, self, MAX_PATH);
  if (!n || n >= MAX_PATH) return 1;
  lstrcpyW(real, self);
  wchar_t *slash = wcsrchr(real, L'\\');
  lstrcpyW(slash ? slash + 1 : real, L"steamwebhelper.orig.exe");

  const wchar_t *rest = args_after_exe(GetCommandLineW());
  // Only the main browser process gets the flags; helpers it starts (--type=...) are
  // launched straight from the real exe anyway.
  BOOL main = !wcsstr(rest, L"--type=");
  size_t len = lstrlenW(real) + lstrlenW(rest) + 256;
  wchar_t *cmd = HeapAlloc(GetProcessHeap(), 0, len * sizeof(wchar_t));
  if (!cmd) return 1;
  wchar_t *p = cmd;
  put(&p, L"\"", 1);
  put(&p, real, lstrlenW(real));
  put(&p, L"\" ", 2);
  // Chromium keeps only the last --disable-features, so add to Steam's list if it has one.
  const wchar_t *feat = main ? wcsstr(rest, FEATURES) : NULL;
  if (feat) {
    size_t head = (size_t)(feat - rest) + lstrlenW(FEATURES);
    put(&p, rest, head);
    put(&p, OCCLUSION, lstrlenW(OCCLUSION));
    put(&p, L",", 1);
    put(&p, rest + head, lstrlenW(rest + head));
  } else {
    put(&p, rest, lstrlenW(rest));
  }
  if (main) {
    put(&p, EXTRA, lstrlenW(EXTRA));
    if (!feat) {
      put(&p, L" ", 1);
      put(&p, FEATURES, lstrlenW(FEATURES));
      put(&p, OCCLUSION, lstrlenW(OCCLUSION));
    }
  }
  *p = 0;

  // If Steam stops this wrapper, the real helper goes with it.
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim = { 0 };
  lim.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (job) SetInformationJobObject(job, JobObjectExtendedLimitInformation, &lim, sizeof lim);

  STARTUPINFOW si = { sizeof si };
  PROCESS_INFORMATION pi;
  if (!CreateProcessW(real, cmd, NULL, NULL, TRUE, CREATE_SUSPENDED, NULL, NULL, &si, &pi)) return 1;
  if (job) AssignProcessToJobObject(job, pi.hProcess);
  ResumeThread(pi.hThread);
  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  return (int)code;
}
