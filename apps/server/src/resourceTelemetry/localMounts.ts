/**
 * Mount tables read without querying any mounted filesystem. `statfs` or `stat` on a network or
 * FUSE mount whose server is gone blocks uninterruptibly, which also stops the machine from
 * suspending, so only probe mounts that are local and not `behindRemote`.
 */
export const LINUX_STORAGE_FS_TYPES: ReadonlySet<string> = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "bcachefs",
  "apfs",
  "hfs",
  "hfsplus",
  "ufs",
  "nilfs2",
]);

const LINUX_REMOTE_FS_TYPES = new Set([
  "9p",
  "afs",
  "beegfs",
  "ceph",
  "cifs",
  "coda",
  "fuse",
  "gfs2",
  "glusterfs",
  "gpfs",
  "lustre",
  "ncpfs",
  "nfs",
  "nfs4",
  "ocfs2",
  "orangefs",
  "prl_fs",
  "pvfs2",
  "smb3",
  "smbfs",
  "vboxsf",
  "virtiofs",
  "vmhgfs",
]);

export interface LinuxMount {
  readonly mount: string;
  readonly root: string;
  readonly fsType: string;
  readonly source: string;
  readonly majorMinor: string;
  readonly options: ReadonlyArray<string>;
  readonly isWslDrive: boolean;
  /** Reaching the path walks through a network or FUSE mount. */
  readonly behindRemote: boolean;
}

export interface DarwinMount {
  readonly device: string;
  readonly mount: string;
  readonly fsType: string;
  readonly flags: ReadonlySet<string>;
  readonly isLocal: boolean;
  readonly behindRemote: boolean;
}

export const unescapeMountField = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

const normalizePosixPath = (path: string) =>
  path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path;

export const posixPathContains = (parent: string, target: string) => {
  const base = normalizePosixPath(parent);
  const child = normalizePosixPath(target);
  return base === "/" || child === base || child.startsWith(`${base}/`);
};

function markBehindRemote<A extends { readonly mount: string }>(
  mounts: ReadonlyArray<A>,
  isRemote: (entry: A) => boolean,
) {
  // Every path walks through `/`, so a remote or FUSE root (some containers) hides nothing.
  const remote = mounts.filter((entry) => entry.mount !== "/" && isRemote(entry));
  return mounts.map((entry) => ({
    ...entry,
    behindRemote: remote.some(
      (other) => other.mount !== entry.mount && posixPathContains(other.mount, entry.mount),
    ),
  }));
}

/** `/proc/self/mountinfo`, keeping the last (visible) mount at each path. */
export function parseLinuxMountTable(mountInfo: string): ReadonlyArray<LinuxMount> {
  const visible = new Map<string, Omit<LinuxMount, "behindRemote">>();
  for (const line of mountInfo.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const mount = normalizePosixPath(unescapeMountField(fields[4] ?? ""));
    if (!mount.startsWith("/")) continue;
    const fsType = fields[separator + 1] ?? "";
    const superOptions = (fields[separator + 3] ?? "").split(/[,;]/);
    visible.set(mount, {
      mount,
      root: unescapeMountField(fields[3] ?? ""),
      fsType,
      source: unescapeMountField(fields[separator + 2] ?? ""),
      majorMinor: fields[2] ?? "",
      options: (fields[5] ?? "").split(","),
      isWslDrive:
        fsType === "drvfs" ||
        (fsType === "9p" &&
          superOptions.includes("aname=drvfs") &&
          superOptions.some((option) => /^path=[A-Za-z]:\\?$/.test(option))),
    });
  }
  return markBehindRemote(
    [...visible.values()],
    (entry) => LINUX_REMOTE_FS_TYPES.has(entry.fsType) || entry.fsType.startsWith("fuse."),
  );
}

/** `/sbin/mount`, which prints the kernel's cached table. Keeps the last (visible) mount at each path. */
export function parseDarwinMountTable(output: string): ReadonlyArray<DarwinMount> {
  const visible = new Map<string, Omit<DarwinMount, "behindRemote">>();
  for (const line of output.split("\n")) {
    const match = /^(.+?) on (\/.*) \(([^()]+)\)$/.exec(line.trim());
    if (!match) continue;
    const device = match[1]!;
    const parts = match[3]!.split(",").map((part) => part.trim());
    const flags = new Set(parts.slice(1));
    const mount = normalizePosixPath(match[2]!);
    visible.set(mount, {
      device,
      mount,
      fsType: parts[0] ?? "",
      flags,
      // A FUSE network mount can claim `local`, but has no disk. ZFS datasets have none either.
      isLocal: flags.has("local") && (device.startsWith("/dev/disk") || parts[0] === "zfs"),
    });
  }
  return markBehindRemote(
    [...visible.values()],
    (entry) => !entry.isLocal && entry.fsType !== "autofs" && entry.fsType !== "devfs",
  );
}
