/** Minimal private entry for synthetic package-consumption checks only. */
export const privateLauncherFixture = `
    export function inspectHostProgram() {}
    export function verifyInstalledModes() {}
    export function installProfile() {}
    export function openInstalledSupervisor() {}
    export function confirmInstalledMigration() {}
    export async function serveInheritedHost() { throw new Error('private-launch-required') }
    export async function serveInstalledHost() { throw new Error('private-launch-required') }
  `
