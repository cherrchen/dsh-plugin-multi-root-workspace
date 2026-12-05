/** Narrow `ssh -G` proof that resolution uses exactly one managed identity and no unsafe mediator. */
export function requireEffectiveManagedSshConfig(stdout: string, path: string, normalize: (value: string) => string = value => value): void {
  const values = (name: string): string[] => stdout.split(/\r?\n/u).flatMap(line => {
    const match = /^(\S+)\s+(.+)$/u.exec(line.trim())
    return match?.[1] === name ? [match[2]!] : []
  })
  const identities = values('identityfile')
  const none = (name: string): boolean => values(name).every(value => value === 'none')
  const only = (name: string, value: string): boolean => {
    const found = values(name)
    return found.length === 1 && found[0] === value
  }
  if (identities.length !== 1 || normalize(identities[0]!) !== normalize(path)
    || !only('identitiesonly', 'yes') || !only('identityagent', 'none')
    || !none('proxycommand') || !none('proxyjump') || !none('hostkeyalias')
    || values('canonicalizehostname').some(value => value !== 'false' && value !== 'no')) {
    throw new Error('the effective SSH configuration does not use the managed identity')
  }
}
