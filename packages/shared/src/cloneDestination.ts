import {
  cloneUrlProtocol,
  cloneUrlRepositoryPath,
  isScpLikeCloneUrl,
  withoutScpQuery,
} from "./cloneUrl.ts";
import {
  isAbsolutePath,
  isExplicitRelativePath,
  isHostPath,
  isNetworkPath,
  ensureBrowseDirectoryPath,
  normalizeProjectPathForDispatch,
  workspaceRelativeFilePath,
} from "./path.ts";

export function getAddProjectInitialQuery(baseDirectory: string | null | undefined): string {
  const trimmed = baseDirectory?.trim() ?? "";
  if (trimmed.length === 0) return "~/";
  // The browser navigates `~/` but not `~\` home paths.
  if (trimmed.startsWith("~\\")) return ensureBrowseDirectoryPath(trimmed.replaceAll("\\", "/"));
  // A bare relative setting such as `Desktop/dev` means a folder under home.
  const isAnchored =
    trimmed === "~" ||
    isAbsolutePath(trimmed) ||
    trimmed.startsWith("~/") ||
    isExplicitRelativePath(trimmed);
  return ensureBrowseDirectoryPath(isAnchored ? trimmed : `~/${trimmed}`);
}

/**
 * A project can be rooted below its repository's top folder. The clone lands at the top,
 * so this is the `/`-separated folder the project opens at once cloned ("" when none).
 */
export function projectSubdirectory(repositoryRoot: string | undefined, workspaceRoot: string) {
  // `workspaceRelativeFilePath` only folds case on a forward-slash UNC root when the path uses `\\`.
  const project = normalizeProjectPathForDispatch(
    isNetworkPath(workspaceRoot) ? `\\\\${workspaceRoot.slice(2)}` : workspaceRoot,
  );
  const relative = workspaceRelativeFilePath(project, repositoryRoot);
  return relative === null || relative === "." ? "" : relative;
}

export function getCloneDirectoryName(repositoryOrRemoteUrl: string | null | undefined): string {
  const trimmed = (repositoryOrRemoteUrl ?? "").trim();
  // Local paths keep both delimiters. SSH remotes keep a literal # in the repository path.
  const isLocalPath =
    !trimmed.includes("://") && (isHostPath(trimmed) || isExplicitRelativePath(trimmed));
  const withoutQuery = isLocalPath
    ? trimmed
    : isScpLikeCloneUrl(trimmed)
      ? withoutScpQuery(trimmed)
      : trimmed.split(cloneUrlProtocol(trimmed) === "ssh" ? "?" : /[?#]/, 1)[0]!;
  const schemeIndex = withoutQuery.indexOf("://");
  const hasHost =
    (schemeIndex >= 0 && !/^file:\/\/\//i.test(withoutQuery)) ||
    /^[^/\\:]+@[^/\\:]+:/.test(withoutQuery);
  const pathPart = schemeIndex >= 0 ? withoutQuery.slice(schemeIndex + "://".length) : withoutQuery;
  const segments = pathPart.split(/[/\\:]+/).filter((segment) => segment.trim().length > 0);
  if (hasHost && segments.length < 2) {
    return "";
  }

  // Git names a clone of `app/.git` after the checkout, `app`.
  const checkout = /(?:^|[/\\:])([^/\\:]+)[/\\]+\.git[/\\]*$/.exec(
    schemeIndex >= 0 ? pathPart.replace(/^[^/\\]*/, "") : pathPart,
  )?.[1];
  const lastSegment = (checkout ?? segments.at(-1) ?? "").trim();
  if (!checkout && hasHost && segments.length === 2 && /^\d+$/.test(lastSegment)) {
    return "";
  }
  const name = lastSegment.endsWith(".git") ? lastSegment.slice(0, -".git".length) : lastSegment;
  return name === "." || name === ".." || checkout === "~" ? "" : name;
}

/** The folder a clone gets below its base: `<repo>`, or `<host>/<owner>/<repo>` like ghq. */
export function getCloneDirectoryPath(
  remoteUrl: string,
  ghqCloneLayout: boolean,
  repository = remoteUrl,
): string {
  return (
    (ghqCloneLayout ? cloneUrlRepositoryPath(remoteUrl) : null) ?? getCloneDirectoryName(repository)
  );
}

export function getCloneDestinationPath(
  directoryPath: string,
  directoryName: string | null | undefined,
): string {
  const name = directoryName?.trim() ?? "";
  if (name.length === 0) {
    return directoryPath;
  }
  const base = ensureBrowseDirectoryPath(directoryPath);
  return `${base}${base.endsWith("\\") ? name.replaceAll("/", "\\") : name}`;
}
