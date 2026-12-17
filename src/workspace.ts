/** Shared worktree and managed bare-mirror recipes; every operator-supplied value is a shell literal. */
export const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"
const DSH_HEAD = '${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}'

/** Worktree prepare recipe against an operator-managed local repository clone. */
export function worktreeCommand(path: string, remote: string): string {
  const git = `git -C ${shellLiteral(path)}`
  return `${git} fetch --no-tags ${shellLiteral(remote)} "${DSH_HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&\n${git} worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"`
}

/** Canonical HTTPS remote URL for a configured repository deployment. */
export function repositoryRemoteUrl(repository: string, provider: 'github' | 'gitea' | 'gitlab' = 'github', baseUrl?: string): string {
  const root = provider === 'github' ? 'https://github.com' : (baseUrl ?? '').replace(/\/$/, '')
  return `${root}/${repository}.git`
}

/** Default managed bare mirror recipe: initializes `<mirrorPath>` on first use, fetches the target head, and creates an isolated worktree. */
export function managedMirrorCommand(mirrorPath: string, remoteUrl: string): string {
  const mirror = shellLiteral(mirrorPath)
  const remote = shellLiteral(remoteUrl)
  return [
    'set -e',
    `if [ ! -d ${mirror} ]; then`,
    `  mkdir -p "$(dirname ${mirror})" && git init --bare ${mirror} && git -C ${mirror} remote add origin ${remote}`,
    'else',
    `  git -C ${mirror} remote set-url origin ${remote}`,
    'fi',
    `git -C ${mirror} fetch --no-tags origin "${DSH_HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"`,
    `git -C ${mirror} worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"`,
  ].join('\n')
}

export type WorkspaceCheck = { ok: boolean; code: 'ready' | 'path' | 'repository' | 'remote' | 'credentials' | 'writable' }
