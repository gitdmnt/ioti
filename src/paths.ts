// File paths as text. The backend sends and takes the paths of the OS it runs on, and the UI does not ask
// which one that is: both the POSIX form (`/a/b`) and the Windows forms (`C:\a\b`, `C:/a/b`, `\\server\share`)
// are read everywhere. The backend still has the last word on a path (`Path::is_absolute` and the like).

/** Whether `p` is absolute on some OS: `/a`, a drive path (`C:\a`, `C:/a`) or a UNC path (`\\server\share`). */
export const isAbsolutePath = (p: string) => /^(\/|\\\\|[a-z]:[\\/])/i.test(p);

/** The parts of `p` between its separators (`/`, and `\` as on Windows). */
export const pathParts = (p: string) => p.split(/[\\/]/);

/** Whether `p` stays below the folder it is joined to: not absolute, no drive, and no `..` part. */
export const isRelativeInside = (p: string) => !/^([\\/]|[a-z]:)/i.test(p) && !pathParts(p).includes("..");
